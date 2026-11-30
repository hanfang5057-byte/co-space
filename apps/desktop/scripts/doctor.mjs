import { resolveBuildEnvironment } from './build-environment.mjs';

try {
  await resolveBuildEnvironment();
} catch (error) {
  console.error(`Desktop environment check failed: ${error.message}`);
  process.exitCode = 1;
}
