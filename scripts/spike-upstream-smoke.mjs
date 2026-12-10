import { Effect, Layer } from 'effect';
import { NodeServices } from '@effect/platform-node';
import { ServiceConfig, Global } from '../dist/upstream/service-config.js';

const state = '/tmp/oac-upstream-smoke';
const layers = Layer.merge(Global.layerWith({ state, config: state + '/config' }), NodeServices.layer);
const run = (eff) => Effect.runPromise(eff.pipe(Effect.provide(layers)));

await run(ServiceConfig.set('hostname', '127.0.0.1'));
console.log('get hostname =', JSON.stringify(await run(ServiceConfig.get('hostname'))));
await run(ServiceConfig.set('env', 'FOO', 'bar')); // upstream: set(key, value=name, nestedValue=value)
console.log('get env FOO =', JSON.stringify(await run(ServiceConfig.get('env', 'FOO'))));
console.log('get remote =', JSON.stringify(await run(ServiceConfig.get('remote'))));
await run(ServiceConfig.unset('env', 'FOO'));
console.log('get env =', JSON.stringify(await run(ServiceConfig.get('env'))));
