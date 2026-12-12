#!/bin/sh
# Bygger dist/yromem-<version>.mcpb (lægges på GitHub Releases som yromem.mcpb) og dist/yromem-<version>.zip.
set -e
cd "$(dirname "$0")/.."
V=$(node -p "require('./package.json').version")
rm -rf build dist && mkdir -p build/yromem dist
cp -R src manifest.json icon.png README.md LICENSE.txt package.json package-lock.json .mcpbignore build/yromem/
(cd build/yromem && npm ci --omit=dev --silent)
# Betydningssøgning: den hurtige ONNX Runtime til Mac (Apple Silicon) og Windows (x64, kun CPU: DirectML-filerne indlæses
# først, hvis GPU'en bruges, og er udeladt). Alle andre computere bruger WebAssembly-udgaven: kun dens Node-indgang og
# den almindelige .wasm-fil beholdes. Mac-biblioteket ligger to gange (navn med og uden fuldt versionsnummer); kun
# libonnxruntime.1.dylib indlæses.
# Billedbiblioteket sharp bruges kun til billeder: erstattes af en lille stub.
(cd build/yromem/node_modules && find onnxruntime-web/dist -type f ! -name ort.node.min.mjs ! -name ort-wasm-simd-threaded.mjs ! -name ort-wasm-simd-threaded.wasm -delete \
  && rm -rf onnxruntime-web/lib sharp @img onnxruntime-node/bin/napi-v*/darwin/arm64/libonnxruntime.1.*.*.dylib onnxruntime-node/bin/napi-v*/linux onnxruntime-node/bin/napi-v*/win32/arm64 \
  onnxruntime-node/bin/napi-v*/win32/x64/DirectML.dll onnxruntime-node/bin/napi-v*/win32/x64/dxcompiler.dll onnxruntime-node/bin/napi-v*/win32/x64/dxil.dll \
  @huggingface/transformers/dist/*.web.* @huggingface/transformers/dist/transformers.js @huggingface/transformers/dist/transformers.min.js \
  && mkdir sharp \
  && printf '{"name":"sharp","version":"0.0.0-yromem-stub","type":"module","main":"index.js"}\n' > sharp/package.json \
  && printf 'export default function sharp() { throw new Error("yromem: images are not supported"); }\n' > sharp/index.js)
npx -y @anthropic-ai/mcpb@2.1.2 validate build/yromem/manifest.json
npx -y @anthropic-ai/mcpb@2.1.2 pack build/yromem "dist/yromem-$V.mcpb" >/dev/null
cp README.md LICENSE.txt dist/
(cd dist && zip -q -X "yromem-$V.zip" "yromem-$V.mcpb" README.md LICENSE.txt && rm README.md LICENSE.txt)
ls -la dist
