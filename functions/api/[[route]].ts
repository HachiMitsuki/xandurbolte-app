import { createApp, type Bindings } from '../../src/server/app';

const app = createApp();

export const onRequest: PagesFunction<Bindings> = ({ request, env }) => app.fetch(request, env);
