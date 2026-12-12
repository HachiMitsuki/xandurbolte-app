import type { Bindings } from '../../src/server/app';
import { handleDownload } from '../../src/server/downloads';

export const onRequest: PagesFunction<Bindings> = (context) =>
  handleDownload(context.request, context.env, () => context.next());
