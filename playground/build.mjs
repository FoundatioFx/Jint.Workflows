// Builds the playground into docs/public/playground/, which the docs site serves at /playground/.
//   1. publishes Jint.Workflows.Playground (WebAssembly, trimmed) into artifacts/playground-runtime/
//   2. copies its _framework/ into playground/web/public/
//   3. builds the Vite app (Monaco + the page) into docs/public/playground/
//   4. with --check, drives every example through the published runtime (playground/check.mjs) and runs
//      the designer's tests, which run every designer template on the runtime too
//
//   node playground/build.mjs [--check] [--skip-dotnet]
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const web = join(here, 'web');
const runtimeOut = join(root, 'artifacts', 'playground-runtime');
const args = new Set(process.argv.slice(2));

function run(command, commandArgs, cwd) {
    console.log(`> ${command} ${commandArgs.join(' ')}`);
    const result = spawnSync(command, commandArgs, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
    if (result.status !== 0) process.exit(result.status ?? 1);
}

if (!args.has('--skip-dotnet')) {
    rmSync(runtimeOut, { recursive: true, force: true });
    run('dotnet', ['publish', join(here, 'Jint.Workflows.Playground', 'Jint.Workflows.Playground.csproj'), '-c', 'Release', '-o', runtimeOut], root);
    const framework = join(web, 'public', '_framework');
    rmSync(framework, { recursive: true, force: true });
    cpSync(join(runtimeOut, 'wwwroot', '_framework'), framework, { recursive: true });
}

if (!existsSync(join(web, 'node_modules'))) run('npm', ['ci', '--no-audit', '--no-fund'], web);
run('npm', ['run', 'build'], web);

if (args.has('--check')) {
    run(process.execPath, [join(here, 'check.mjs'), join(web, 'public')], root);
    run('npm', ['test'], web);
}
