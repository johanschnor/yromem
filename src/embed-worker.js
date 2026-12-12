// Hjælpeproces til betydningssøgning: indlæser sprogmodellen og laver vektorer. Den startes af embed.js,
// når der er brug for den, og afsluttes igen efter et stykke tid uden brug, så de ~600 MB RAM gives tilbage.
// Kører enten som egen proces (fork) eller som tråd: Claude Desktops indbyggede Node (Electron) kan ikke starte
// en ny Node-proces, fordi "run as node" er slået fra i appen, så der bruges en tråd.
const { parentPort, workerData } = await import('node:worker_threads');
const { cacheDir, model, revision, backend = 'native' } = parentPort ? workerData : JSON.parse(process.argv[2]);
const send = (m) => (parentPort ? parentPort.postMessage(m) : process.send(m));
let pipe;
try {
  if (backend === 'native' && process.env.YROMEM_TEST_NATIVE_FAIL) throw new Error('native runtime missing (test)');
  let opts = { device: 'cpu' }; // altid CPU: på Windows indlæses DirectML (GPU) ellers, og de filer er ikke med i pakken
  if (backend === 'wasm') {
    // WebAssembly-udgaven af ONNX Runtime virker på alle computere (Intel-Mac, Linux, Windows på ARM), ca. 5 gange langsommere.
    // Den sættes ind via transformers' globale krog, før biblioteket indlæses, og læser sine filer fra pakken (ingen netværk).
    const dist = new URL('../node_modules/onnxruntime-web/dist/', import.meta.url);
    const ort = await import(new URL('ort.node.min.mjs', dist).href);
    ort.env.wasm.numThreads = 1; // flere tråde gav ingen fart i målingerne, kun mere RAM
    ort.env.wasm.proxy = false;
    ort.env.wasm.wasmPaths = dist.href;
    globalThis[Symbol.for('onnxruntime')] = ort;
    // transformers kræver onnxruntime-node, så snart det indlæses, og det fejler på computere uden den native fil
    // (Intel-Mac, Linux). En pladsholder i require-cachen gør, at den native fil aldrig rørs.
    const { createRequire } = await import('node:module');
    const req = createRequire(new URL('../node_modules/@huggingface/transformers/package.json', import.meta.url));
    const native = req.resolve('onnxruntime-node');
    req.cache[native] = { id: native, filename: native, loaded: true, exports: ort, children: [], paths: [] };
    opts = { device: 'auto', session_options: { executionProviders: ['wasm'] } };
  }
  const { pipeline, env } = await import('@huggingface/transformers');
  env.cacheDir = cacheDir;
  env.allowLocalModels = false;
  pipe = await pipeline('feature-extraction', model, { dtype: 'q8', revision, ...opts });
  send({ t: 'ready' });
} catch (e) {
  send({ t: 'error', error: e?.message ?? String(e) });
  process.exit(1);
}
(parentPort ?? process).on('message', async ({ id, texts }) => {
  try {
    const out = [];
    for (let i = 0; i < texts.length; i += 16) {
      const t = await pipe(texts.slice(i, i + 16), { pooling: 'mean', normalize: true });
      const [n, dim] = t.dims;
      for (let j = 0; j < n; j++) out.push(Array.from(t.data.subarray(j * dim, (j + 1) * dim)));
    }
    send({ id, vecs: out });
  } catch (e) {
    send({ id, error: e?.message ?? String(e) });
  }
});
if (!parentPort) process.on('disconnect', () => process.exit(0));
