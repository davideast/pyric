import { judge } from './out/item-step.mjs';

const allowed = judge({
  before: { count: 4, ownerId: 'user-1' },
  after: { count: 5, ownerId: 'user-1' },
  input: {},
});
const denied = judge({
  before: { count: 4, ownerId: 'user-1' },
  after: { count: 5, ownerId: 'user-2' },
  input: {},
});

console.log(JSON.stringify({ allowedOk: allowed.ok, deniedOk: denied.ok, deniedRequirement: denied.requirement }));
