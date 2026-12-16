import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { build } from 'esbuild';

const outFile = resolve(process.cwd(), 'server/assets/sandbox-vendor.iife.js');

async function main(): Promise<void> {
  await mkdir(dirname(outFile), { recursive: true });

  await build({
    stdin: {
      contents: `
        import * as preact from 'preact';
        import * as hooks from 'preact/hooks';
        import htm from 'htm';

        const html = htm.bind(preact.h);
        const vendor = {
          preact,
          hooks,
          htm,
          h: preact.h,
          render: preact.render,
          Component: preact.Component,
          Fragment: preact.Fragment,
          html,
          ...hooks,
        };

        globalThis.preact = preact;
        globalThis.preactHooks = hooks;
        globalThis.htm = htm;
        globalThis.html = html;
        globalThis.FanyaSandboxVendor = vendor;
      `,
      resolveDir: process.cwd(),
      loader: 'js',
    },
    bundle: true,
    format: 'iife',
    minify: true,
    target: ['es2020'],
    outfile: outFile,
  });

  console.log(`Built offline sandbox vendor bundle at ${outFile}`);
}

main().catch((err) => {
  console.error('Failed to build sandbox vendor bundle:', err);
  process.exit(1);
});
