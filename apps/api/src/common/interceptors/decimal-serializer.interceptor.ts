import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { plain } from '@billnova/billing-engine';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';

/**
 * Serialises Prisma `Decimal` values in a response as JSON numbers.
 *
 * Money and quantities are stored as DECIMAL for exactness (Phase 0 / F1), and
 * Prisma hands them back as `Decimal` objects whose `toJSON` yields a *string*.
 * Without this interceptor every amount in every response would silently turn
 * from `118` into `"118"`, breaking arithmetic and `toFixed` in the web app and
 * in any other client, with no compiler error anywhere to warn us.
 *
 * Amounts are at most 4dp and far inside the range where a double represents
 * them exactly, so nothing is lost on the way out. Exactness is kept where it
 * matters -- in storage and in arithmetic, both of which stay on `Decimal`.
 *
 * See docs/ACCOUNTING_ROADMAP.md section 3 (F1).
 */
@Injectable()
export class DecimalSerializerInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<any> {
    return next.handle().pipe(map((data) => plain(data)));
  }
}
