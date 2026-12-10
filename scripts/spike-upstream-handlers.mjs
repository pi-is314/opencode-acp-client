import { Effect, Layer, Option } from 'effect';
import { NodeServices } from '@effect/platform-node';
import { Global, ServiceConfig, get, set, unset, Commands } from '../dist/upstream/service-config.js';

const state = '/tmp/oac-upstream-handlers';
const layers = Layer.merge(Global.layerWith({ state, config: state + '/config' }), NodeServices.layer);
const run = (eff) => Effect.runPromise(eff.pipe(Effect.provide(layers)));

console.log('spec subcommands:', Object.keys(Commands.commands.service.commands));
await run(set({ key: 'hostname', value: '127.0.0.1', nestedValue: Option.none() }));
await run(get({ key: Option.some('hostname'), name: Option.none() }));
await run(set({ key: 'env', value: 'FOO', nestedValue: Option.some('bar') }));
await run(get({ key: Option.some('env'), name: Option.some('FOO') }));
await run(unset({ key: 'env', name: Option.some('FOO') }));
await run(get({ key: Option.some('env'), name: Option.none() }));
