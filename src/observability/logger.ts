import { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'crypto';
import * as Sentry from '@sentry/node';

type LogLevel = 'info' | 'warn' | 'error';
type LogFields = Record<string, unknown>;

export const logEvent = (level: LogLevel, event: string, fields: LogFields = {}) => {
  const record = {
    timestamp: new Date().toISOString(),
    level,
    service: 'beerpassport-server',
    event,
    ...fields,
  };
  const line = JSON.stringify(record);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};

export const safeErrorMessage = (message: string) =>
  message
    .replace(/\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^\s"'`]+/gi, '$1://[REDACTED]')
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:password|token|secret|access_token|refresh_token)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(
      /(["']?\b(?:password|token|secret|private[_-]?key|authorization|access[_-]?token|refresh[_-]?token)["']?\s*[:=]\s*["']?)[^\s,"'};]+/gi,
      '$1[REDACTED]',
    )
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(
      /\b(?:SELECT|INSERT|UPDATE|DELETE|WITH|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE)\b[\s\S]*/i,
      '[REDACTED_SQL]',
    );

const sensitiveBreadcrumbField =
  /(?:url|uri|path|query|header|body|token|secret|password|authorization|cookie|credential|params?|request)/i;

const sanitizeBreadcrumbValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(sanitizeBreadcrumbValue);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, nested]) =>
        sensitiveBreadcrumbField.test(key) ? [] : [[key, sanitizeBreadcrumbValue(nested)]],
      ),
    );
  }
  if (typeof value === 'string') {
    if (/[?#]|https?:\/\/|(?:^|\s)\/(?:[^\s]*)/i.test(value)) return '[REDACTED]';
    return safeErrorMessage(value);
  }
  return value;
};

const sanitizeBreadcrumb = (breadcrumb: Sentry.Breadcrumb): Sentry.Breadcrumb | null => {
  // HTTP integrations include full request URLs, often with dynamic identifiers.
  if (/^(?:http|xhr|fetch)(?:[.:/]|$)/i.test(breadcrumb.category || '')) return null;

  if (breadcrumb.message) {
    if (
      /[?#]|https?:\/\/|\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\//i.test(breadcrumb.message)
    ) {
      return null;
    } else {
      breadcrumb.message = safeErrorMessage(breadcrumb.message);
    }
  }
  if (breadcrumb.data) {
    breadcrumb.data = sanitizeBreadcrumbValue(breadcrumb.data) as Record<string, unknown>;
  }
  return breadcrumb;
};

/** Remove sensitive request fields and credential-like text before Sentry sends an error. */
export const sanitizeSentryEvent = (event: Sentry.Event) => {
  if (event.message) event.message = safeErrorMessage(event.message);
  event.exception?.values?.forEach(exception => {
    if (exception.value) exception.value = safeErrorMessage(exception.value);
  });

  if (event.request) {
    // The path can contain user supplied identifiers, even without a query string.
    delete event.request.url;
    delete event.request.headers;
    delete event.request.cookies;
    delete event.request.data;
    delete event.request.query_string;
  }

  if (event.breadcrumbs) {
    event.breadcrumbs = event.breadcrumbs
      .map(sanitizeBreadcrumb)
      .filter((breadcrumb): breadcrumb is Sentry.Breadcrumb => breadcrumb !== null);
  }

  delete event.user;
  if (event.contexts) {
    delete event.contexts.user;
    const trace = event.contexts.trace;
    if (trace) {
      event.contexts.trace = {
        trace_id: trace.trace_id,
        span_id: trace.span_id,
        ...(trace.parent_span_id !== undefined && { parent_span_id: trace.parent_span_id }),
        ...(trace.op !== undefined && { op: trace.op }),
        ...(trace.status !== undefined && { status: trace.status }),
      };
    }
  }

  // Arbitrary extras may contain raw database or request data.
  delete event.extra;
  return event;
};

/** Keep transaction timings while removing route names and span-specific request data. */
export const sanitizeSentryTransaction = (event: Sentry.Event) => {
  sanitizeSentryEvent(event);
  event.transaction = 'http.transaction';
  delete event.tags;
  event.spans?.forEach(span => {
    // Span names are aliases for descriptions in this Sentry SDK generation.
    span.name = 'operation';
    delete span.description;
    span.data = {};
    span.tags = {};
    delete span.transaction;
  });
  return event;
};

export const logRequestError = (error: unknown, requestId: string) => {
  const err = error instanceof Error ? error : new Error('Non-Error exception');
  const frames = err.stack
    ?.split('\n')
    .slice(1)
    .filter(line => /^\s+at\s/.test(line))
    .map(line => line.trim());
  logEvent('error', 'request_error', {
    requestId,
    error: {
      type: err.name,
      message: safeErrorMessage(err.message),
      ...(frames?.length ? { stack: frames } : {}),
    },
  });
};

export const logDatabaseEvent = (level: 'warn' | 'error', target: string, message: string) => {
  const safeMessage = safeErrorMessage(message);
  logEvent(level, 'database_client_event', { target, message: safeMessage });
  if (level === 'error') {
    Sentry.captureException(new Error(`Prisma ${target}: ${safeMessage}`));
  }
};

/** Log and report an exception caught by an endpoint instead of Express error middleware. */
export const reportCaughtError = (error: unknown, requestId: string) => {
  const err = error instanceof Error ? error : new Error('Non-Error exception');
  logRequestError(err, requestId);
  const reportedError = new Error(safeErrorMessage(err.message));
  reportedError.name = err.name;
  if (err.stack) {
    reportedError.stack = `${reportedError.name}: ${reportedError.message}\n${err.stack
      .split('\n')
      .slice(1)
      .join('\n')}`;
  }
  Sentry.withScope(scope => {
    scope.setLevel('error');
    scope.setTag('request_id', requestId);
    Sentry.captureException(reportedError);
  });
};

/** Emit one privacy-conscious JSON access record when each response completes. */
export const requestLogger = (req: Request, res: Response, next: NextFunction) => {
  const requestId = randomUUID();
  const startedAt = process.hrtime.bigint();
  res.locals.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    const statusCode = res.statusCode;
    const level: LogLevel = statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';
    const routePath = req.route?.path;
    const route = typeof routePath === 'string' ? `${req.baseUrl}${routePath}` : 'unmatched';
    if (statusCode >= 500) {
      Sentry.withScope(scope => {
        scope.setLevel('error');
        scope.setTag('request_id', requestId);
        scope.setContext('http_response', {
          method: req.method,
          route,
          statusCode,
        });
        Sentry.captureMessage('HTTP 5xx response');
      });
    }
    logEvent(level, 'http_request', {
      requestId,
      method: req.method,
      route,
      statusCode,
      durationMs: Number(durationMs.toFixed(2)),
    });
  });
  next();
};
