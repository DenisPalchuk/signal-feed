import { createApplication } from "./init";

export default {
  async fetch(request, env): Promise<Response> {
    return createApplication(env).fetch(request);
  },
  async scheduled(controller, env): Promise<void> {
    await createApplication(env).scheduled(controller);
  },
} satisfies ExportedHandler<Env>;
