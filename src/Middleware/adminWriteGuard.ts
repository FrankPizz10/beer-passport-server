import { Request, Response, NextFunction } from 'express';

export function isLegacyAdminWriteAllowed(method: string, originalUrl: string): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) return true;
  const path = originalUrl.split('?')[0];
  return /^\/admin\/collections(?:\/|$)/.test(path);
}

export function legacyAdminWriteGuard(req: Request, res: Response, next: NextFunction) {
  if (isLegacyAdminWriteAllowed(req.method, req.originalUrl)) return next();
  return res.status(403).json({ message: 'Legacy admin writes are disabled.' });
}
