import { createApp, type Bindings } from '../../src/server/app';

const app = createApp();

export const onRequest: PagesFunction<Bindings> = (context) => app.fetch(context.request, context.env, {
  waitUntil: (promise: Promise<unknown>) => context.waitUntil(promise),
  passThroughOnException: () => context.passThroughOnException(),
  props: {},
});
