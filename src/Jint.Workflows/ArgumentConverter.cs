using System.Runtime.CompilerServices;
using Jint.Native;
using Jint.Native.Object;
using Jint.Runtime;
using Jint.Runtime.Interop;

namespace Jint.Workflows;

/// <summary>
/// Converts script values to CLR objects the way <see cref="JsValue.ToObject"/> does, but safely
/// for hostile values: each property is read once, so a getter can't return one value to a check
/// and another to the conversion; nesting and cycles are refused with an error the script can
/// catch, because a stack overflow would kill the process; and the interpreter's limits
/// (timeout, memory, cancellation) apply while a large value is walked.
/// </summary>
internal sealed class ArgumentConverter(Engine engine, Options options)
{
    private const int MaxDepth = 64;
    private const int ValuesPerCheck = 1_000;

    private readonly HashSet<ObjectInstance> _path = new(ReferenceEqualityComparer.Instance);
    private int _values;

    public static object?[] Convert(Engine engine, Options options, JsValue[] args)
    {
        var converter = new ArgumentConverter(engine, options);
        var result = new object?[args.Length];
        for (var i = 0; i < args.Length; i++)
        {
            result[i] = converter.Convert(args[i]);
        }

        return result;
    }

    private object? Convert(JsValue value)
    {
        // Interpreter limits aren't checked in host code, and a value that refers to the same
        // object many times is far larger converted than it is in the script.
        if (++_values % ValuesPerCheck == 0) engine.Constraints.Check();

        if (value.IsUndefined()) return null;
        if (value is not ObjectInstance obj || IsLeaf(obj)) return value.ToObject();

        if (_path.Count >= MaxDepth || !RuntimeHelpers.TryEnsureSufficientExecutionStack())
            throw Error($"Arguments can't be nested more than {MaxDepth} levels deep.");
        if (!_path.Add(obj)) throw Error("Arguments can't contain cycles.");
        try
        {
            return IsArray(obj) ? ConvertArray(obj) : ConvertObject(obj);
        }
        finally
        {
            _path.Remove(obj);
        }
    }

    private object?[] ConvertArray(ObjectInstance array)
    {
        var length = TypeConverter.ToNumber(array.Get("length"));
        // Grown as it's read: a sparse array can claim billions of elements.
        var items = new List<object?>();
        for (uint i = 0; i < length; i++)
        {
            var item = array is JsArray jsArray ? jsArray[i] : array.Get(JsNumber.Create(i));
            items.Add(Convert(item));
        }

        return items.ToArray();
    }

    private object ConvertObject(ObjectInstance obj)
    {
        IDictionary<string, object?>? result = null;
        foreach (var key in obj.GetOwnPropertyKeys())
        {
            if (!obj.GetOwnProperty(key).Enumerable) continue;
            result ??= Create(obj);
            result.Add(key.ToString(), Convert(obj.Get(key)));
        }
        // Nothing to read, so Jint's own conversion can't recurse. It also covers the kinds of
        // object it treats specially (errors, for example).
        return result ?? (IsProxy(obj) ? Create(obj) : obj.ToObject());
    }

    private IDictionary<string, object?> Create(ObjectInstance obj) =>
        options.Interop.CreateClrObject?.Invoke(obj) ?? new System.Dynamic.ExpandoObject();

    private static bool IsLeaf(ObjectInstance obj) => obj is IObjectWrapper or Jint.Native.Function.Function
        or JsTypedArray or JsArrayBuffer or JsDate or JsRegExp or JsError;

    // Jint converts a proxy's target directly, without a depth limit, so read proxies like any object.
    private static bool IsProxy(ObjectInstance obj) => obj.GetType().Name == "JsProxy";

    private static bool IsArray(ObjectInstance obj) =>
        obj is JsArray || (IsProxy(obj) && obj.GetOwnProperty("length") is { Enumerable: false } length && length.Value?.IsNumber() == true);

    private JavaScriptException Error(string message) =>
        new(engine.Intrinsics.TypeError.Construct([message], engine.Intrinsics.TypeError));
}
