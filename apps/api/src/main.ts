import "reflect-metadata";
// Sentry must initialise before NestFactory.create — its OpenTelemetry-based
// instrumentation patches import hooks, and the patching only catches code
// loaded after init runs. A blank SENTRY_DSN_API makes init a no-op.
import { shutdownPostHog } from "./observability/posthog";
import { initSentry } from "./observability/sentry";
initSentry();

import { NestFactory } from "@nestjs/core";
import { Logger } from "@nestjs/common";
import { rootModuleFor } from "./root-module";
import { configureCors } from "./common/cors";

async function bootstrap() {
  // rawBody: true makes req.rawBody (Buffer) available alongside the parsed
  // req.body. Required for Paystack webhook signature verification — Paystack
  // computes HMAC-SHA512 over the raw bytes before JSON parsing occurs.
  // NestJS 10 populates both; existing ZodValidationPipe / body-reading
  // middleware is unaffected.
  const app = await NestFactory.create(rootModuleFor(process.env.API_MODE), { rawBody: true });
  app.setGlobalPrefix("api/v1");

  const corsOrigins = configureCors(app);

  const port = Number(process.env.API_PORT ?? 4000);
  await app.listen(port);

  // Flush server-side analytics before a Fly machine stops, so the last few
  // seconds of events are not dropped. A no-op when POSTHOG_API_KEY is unset.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      void shutdownPostHog().finally(() => process.exit(0));
    });
  }

  Logger.log(
    `School Kit ${process.env.API_MODE === "cbt-delivery" ? "exam delivery service" : "API"} listening on http://localhost:${port}`,
    "Bootstrap",
  );
  Logger.log(`CORS enabled for origins: ${corsOrigins.join(", ")}`, "Bootstrap");
}

void bootstrap();
