import express, { Express, NextFunction, Request, Response } from 'express';
import cors from 'cors';
import bodyParser from 'body-parser';
import dotenv from 'dotenv';
import { createContext } from '../context';
import { decodeAPIKey, decodeUserToken } from './Middleware/authUsers';
import adminRoutes from './Routes/admins';
import { artworkRouter } from './Routes/artwork';
import { artworkAdminDb, verifiedArtworkAdminDb } from './Artwork/adminDb';
import { artworkAuthorization } from './Artwork/authorization';
import userRoutes from './Routes/users';
import beerRoutes from './Routes/beers';
import breweryRoutes from './Routes/breweries';
import userbeerRoutes from './Routes/userbeers';
import userbadgeRoutes from './Routes/userbadges';
import collectionbeerRoutes from './Routes/collectionbeers';
import collectionRoutes from './Routes/collections';
import friendRoutes from './Routes/friends';
import notificationsRoutes from './Routes/notifications';
import * as Sentry from '@sentry/node';
import { Expo } from 'expo-server-sdk';
import secureRoutes from './Routes/secure';
import discoveryRoutes from './Routes/discovery';
import {
  logEvent,
  logRequestError,
  requestLogger,
  sanitizeSentryEvent,
  sanitizeSentryTransaction,
} from './observability/logger';
import { getHealthStatus } from './serverHealth';

dotenv.config();

const app: Express = express();
const PORT = process.env.PORT || '3000';
export const expo = new Expo();

// The native profiler may be unavailable in local Docker/Apple Silicon
// environments. It is only needed for the deployed Sentry setup, so load it
// when that integration is configured and outside local DEV mode.
const PROFILING_INTEGRATIONS =
  process.env.ENVIRONMENT === 'DEV' || !process.env.SENTRY_DSN
    ? []
    : [
        // eslint-disable-next-line @typescript-eslint/no-var-requires, import/no-extraneous-dependencies
        new (require('@sentry/profiling-node').ProfilingIntegration)(),
      ];

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  sendDefaultPii: false,
  beforeSend: event => sanitizeSentryEvent(event),
  beforeSendTransaction: event => sanitizeSentryTransaction(event),
  integrations: [
    // enable HTTP calls tracing
    new Sentry.Integrations.Http({ tracing: true }),
    // enable Express.js middleware tracing
    new Sentry.Integrations.Express({ app }),
    ...PROFILING_INTEGRATIONS,
  ],
  tracesSampleRate: 1.0,
});

// The request handler must be the first middleware on the app
app.use(Sentry.Handlers.requestHandler());

// TracingHandler creates a trace for every incoming request
app.use(Sentry.Handlers.tracingHandler());

// Keep request telemetry before parsers and routes so failed parses, auth
// failures, and normal route responses all produce one access record.
app.use(requestLogger);
app.use(cors());
// Authenticate before accepting the larger, bounded ingestion body.
app.use(
  '/admin/artwork',
  artworkRouter(artworkAdminDb, undefined, artworkAuthorization(verifiedArtworkAdminDb)),
);

app.use(
  bodyParser.urlencoded({
    extended: false,
  }),
);

app.use(bodyParser.json());

// Keep an unauthenticated application and database readiness check available
// to the deployment health probe. It returns no database details.
app.get('/health', async (_req: Request, res: Response) => {
  const health = await getHealthStatus();
  return res.status(health.statusCode).json(health.body);
});

// The /api/v1 discovery router is mounted before the generic /api mount so
// its routes pass through decodeUserToken exactly once (the /api prefix
// would otherwise match /api/v1 as well). Unmatched /api/v1 paths fall
// through to the legacy stack and 404 there.
app.use('/api/v1', decodeUserToken, discoveryRoutes);
app.use('/api', decodeUserToken);
app.use('/secure', decodeAPIKey);
app.use(adminRoutes);
app.use(userRoutes);
app.use(beerRoutes);
app.use(breweryRoutes);
app.use(userbeerRoutes);
app.use(userbadgeRoutes);
app.use(collectionRoutes);
app.use(collectionbeerRoutes);
app.use(friendRoutes);
app.use(notificationsRoutes);
app.use(secureRoutes);

app.get('/', (req: Request, res: Response) => {
  return res.send('BeerPassport Server Running! Stay Thirsty!');
});

// The Sentry error handler must be registered AFTER every route: error
// middleware only sees errors that handlers registered before it forward
// with next(err), so in its old position (before the routes) it could
// never receive a route error. It captures the error for monitoring and
// forwards it, which is why the final responder below comes after it:
// Sentry records, the responder answers.
app.use(Sentry.Handlers.errorHandler());

// Final error responder: anything that reaches here is an unexpected
// failure already captured by Sentry above. Answer with a safe generic
// error in the API's existing style; the raw error, its message, and
// its stack never reach the client.
app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    return next(err);
  }
  logRequestError(err, String(res.locals.requestId || 'unknown'));
  return res.status(500).json({ Error: 'Something went wrong' });
});

export const prismaCtx = createContext();

export const server = app.listen(PORT, () => {
  logEvent('info', 'server_started', { port: PORT || null });
});
