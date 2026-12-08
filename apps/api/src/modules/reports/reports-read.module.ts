import { Module } from "@nestjs/common";

import { CalendarModule } from "../calendar/calendar.module.js";
import { AnalyticsService } from "./analytics.service.js";
import { CompletenessService } from "./completeness.service.js";

// The report calculations alone (no controllers, no export queue), for read-only callers such as the SchoolKit
// Assistant's summaries. Both services are stateless and read through the tenant client, so a second instance
// beside ReportsModule's own shares nothing but code. Kept apart so a caller does not pull in the export queues.
@Module({ imports: [CalendarModule], providers: [CompletenessService, AnalyticsService], exports: [AnalyticsService] })
export class ReportsReadModule {}
