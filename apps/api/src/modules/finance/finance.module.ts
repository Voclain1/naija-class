import { Module } from "@nestjs/common";

import { ReminderCampaignsModule } from "../reminder-campaigns/reminder-campaigns.module";
import { FinanceController } from "./finance.controller.js";
import { FinanceVisibilityController } from "./finance-visibility.controller.js";
import { FinanceVisibilityService } from "./finance-visibility.service.js";
import { FinanceService } from "./finance.service.js";
import { StudentChargeService } from "./student-charge.service.js";
import { StudentFinanceSearchController } from "./student-finance-search.controller.js";
import { StudentFinanceSearchService } from "./student-finance-search.service.js";
import { StudentChargesController } from "./student-charges.controller.js";

@Module({
  // POST /finance/debtors/remind queues through the reminder-campaign
  // journal (2026-12-18); FinanceService itself calls no provider.
  imports: [ReminderCampaignsModule],
  controllers: [FinanceController, FinanceVisibilityController, StudentChargesController, StudentFinanceSearchController],
  providers: [FinanceService, FinanceVisibilityService, StudentChargeService, StudentFinanceSearchService],
  exports: [FinanceService, StudentChargeService],
})
export class FinanceModule {}
