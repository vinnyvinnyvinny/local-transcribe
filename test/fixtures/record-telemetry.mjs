// Preloaded by telemetry.test.ts. Records the variable at the moment ONNX Runtime's native library loads.
import { appendFileSync } from 'node:fs';

const dlopen = process.dlopen;
process.dlopen = function (module, filename, ...rest) {
  if (filename.includes('onnxruntime')) {
    appendFileSync(process.env.TELEMETRY_LOG, `${process.env.ORT_DISABLE_TELEMETRY}\n`);
  }
  return dlopen.call(this, module, filename, ...rest);
};
