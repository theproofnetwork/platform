/**
 * The test relay is the light relay (light-relay.ts), kept under its old name so the tests and demos that start one
 * need no change: `startDevRelay(deps, port, options)` is `startLightRelay`, in memory unless a `storePath` is given.
 */
export { startLightRelay as startDevRelay, type LightRelay as DevRelay, type LightRelayOptions } from './light-relay.ts';
