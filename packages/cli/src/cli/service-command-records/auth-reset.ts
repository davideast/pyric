import type { ServiceCommandHandler } from '../service-commands.js';
const run: ServiceCommandHandler = async (parsed) => {
  const { runAuthReset } = await import('../auth-identity.js');
  return runAuthReset(parsed);
};
export default run;
