import { createApp, type Bindings } from '../../src/server/app';

const app = createApp();
export const onRequest: PagesFunction<Bindings> = (context) => {
  const executionCtx = {
    waitUntil: (promise: Promise<unknown>) => context.waitUntil(promise),
    passThroughOnException: () => context.passThroughOnException(),
    props: {},
  };
  return app.fetch(context.request, context.env, executionCtx);
};
