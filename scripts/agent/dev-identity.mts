import { devIdentity } from './identity.mts';

const [action = 'verify'] = process.argv.slice(2);
try {
  const identity = devIdentity({ cwd: process.cwd() });
  if (action === 'verify') {
    console.log(JSON.stringify(identity.verify(), null, 2));
  } else if (action === 'whoami') {
    console.log(
      JSON.stringify(
        {
          actor: identity.actor(),
          appId: identity.config.appId,
          installationId: identity.config.installationId,
          repository: identity.config.repository,
        },
        null,
        2,
      ),
    );
  } else {
    throw new Error('Expected verify or whoami');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Development identity failed');
  process.exitCode = 1;
}
