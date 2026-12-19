// TypeScript to JavaScript by blanking the types out with spaces, the way ts-blank-space and
// Node's type stripping do. Every character keeps its offset and line, so what the engine
// reports (statement offsets) lines up with the TypeScript the designer and editor show.
import { parse } from '@babel/parser';
import type * as t from '@babel/types';

export class StripError extends Error {
    readonly offset: number;
    constructor(message: string, offset: number) { super(message); this.offset = offset; }
}

export function stripTypes(code: string): string {
    const ast = parse(code, { sourceType: 'unambiguous', plugins: ['typescript'], errorRecovery: false });
    const chars = code.split('');
    const blank = (start: number, end: number, newlines = false) => {
        for (let i = start; i < end; i++) if (newlines || (chars[i] !== '\n' && chars[i] !== '\r')) chars[i] = ' ';
    };
    const visit = (node: t.Node | null | undefined, parent?: t.Node) => {
        if (!node || typeof node.type !== 'string') return;
        switch (node.type) {
            case 'TSInterfaceDeclaration':
            case 'TSTypeAliasDeclaration':
            case 'TSDeclareFunction':
                blank(node.start!, node.end!);
                return;
            case 'TSModuleDeclaration':
                if (node.declare) { blank(node.start!, node.end!); return; }
                throw new StripError('Namespaces aren\'t supported here. Use plain objects and functions.', node.start!);
            case 'TSEnumDeclaration':
                if (node.declare) { blank(node.start!, node.end!); return; }
                throw new StripError('Enums aren\'t supported here. Use an object, or a union of strings.', node.start!);
            case 'TSParameterProperty':
                throw new StripError('Parameter properties aren\'t supported here. Assign the field in the constructor.', node.start!);
            case 'TSImportEqualsDeclaration':
            case 'TSExportAssignment':
                throw new StripError('This TypeScript module syntax isn\'t supported here.', node.start!);
            case 'VariableDeclaration':
                if (node.declare) { blank(node.start!, node.end!); return; }
                break;
            case 'ClassDeclaration':
                if (node.declare) { blank(node.start!, node.end!); return; }
                if (node.abstract) blank(node.start!, node.start! + 'abstract'.length);
                break;
            case 'ExportNamedDeclaration':
                if (node.exportKind === 'type' || (node.declaration && /^TS(Interface|TypeAlias)Declaration$|^TSDeclareFunction$/.test(node.declaration.type))) {
                    blank(node.start!, node.end!);
                    return;
                }
                break;
            case 'ImportDeclaration':
                if (node.importKind === 'type') { blank(node.start!, node.end!); return; }
                break;
            case 'TSTypeAnnotation':
            case 'TSTypeParameterDeclaration':
            case 'TSTypeParameterInstantiation':
                blank(node.start!, node.end!);
                return;
            case 'TSAsExpression':
            case 'TSSatisfiesExpression':
                visit(node.expression, node);
                blank(node.expression.end!, node.end!);
                return;
            case 'TSNonNullExpression':
                visit(node.expression, node);
                blank(node.end! - 1, node.end!);
                return;
            case 'TSTypeAssertion':
                blank(node.start!, node.expression.start!);
                visit(node.expression, node);
                return;
            case 'TSInstantiationExpression':
                visit(node.expression, node);
                blank(node.expression.end!, node.end!);
                return;
            case 'Identifier':
                if (node.optional) {
                    // f(a?: string) and f(a?)
                    const q = code.indexOf('?', node.start! + node.name.length);
                    const limit = node.typeAnnotation ? node.typeAnnotation.start! : node.end!;
                    if (q >= 0 && q < limit) blank(q, q + 1);
                }
                break;
            case 'ArrowFunctionExpression':
                // The arrow can't start a new line, so a return type that spans lines is blanked newlines and all.
                if (node.returnType) { blank(node.returnType.start!, node.returnType.end!, true); node.returnType = null; }
                break;
            case 'TSIndexSignature':
                blank(node.start!, node.end!);
                return;
            case 'VariableDeclarator':
                if (node.definite) {
                    const bang = code.indexOf('!', node.id.start! + (node.id.type === 'Identifier' ? node.id.name.length : 0));
                    if (bang >= 0) blank(bang, bang + 1);
                }
                break;
            case 'ClassProperty':
            case 'ClassMethod':
            case 'ClassPrivateProperty':
                if (node.type !== 'ClassPrivateProperty' && (node.abstract || (node.type === 'ClassProperty' && node.declare))) { blank(node.start!, node.end!); return; }
                stripModifiers(code, node, blank);
                break;
        }
        // function f(this: Window, a) — the `this` parameter only exists for the type checker.
        if ((node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ClassMethod' || node.type === 'ObjectMethod') && node.params[0]?.type === 'Identifier' && node.params[0].name === 'this') {
            const first = node.params[0];
            const next = node.params[1];
            blank(first.start!, next ? next.start! : code.indexOf(')', first.end!));
            node.params = node.params.slice(1);
        }
        if ((node.type === 'ClassDeclaration' || node.type === 'ClassExpression') && node.implements?.length) {
            const first = node.implements[0];
            const keyword = code.lastIndexOf('implements', first.start!);
            blank(keyword, node.implements[node.implements.length - 1].end!);
        }
        for (const key of Object.keys(node) as (keyof t.Node)[]) {
            if (key === 'leadingComments' || key === 'trailingComments' || key === 'innerComments' || key === 'loc' || key === 'extra') continue;
            const value = (node as unknown as Record<string, unknown>)[key];
            if (Array.isArray(value)) for (const v of value) visit(v as t.Node, node);
            else if (value && typeof value === 'object' && 'type' in (value as object)) visit(value as t.Node, node);
        }
        void parent;
    };
    visit(ast.program);
    return chars.join('');
}

function stripModifiers(code: string, node: t.Node & { key: t.Node }, blank: (s: number, e: number) => void) {
    // public/private/protected/readonly/override before the member name.
    const head = code.slice(node.start!, node.key.start!);
    for (const m of head.matchAll(/\b(public|private|protected|readonly|override)\b/g)) blank(node.start! + m.index!, node.start! + m.index! + m[0].length);
}
