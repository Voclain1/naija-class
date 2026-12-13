import { PaystackModule } from "../../common/paystack/paystack.module.js";
import { PublicOnlinePaymentsService } from "./public-online-payments.service.js";
import { Module } from "@nestjs/common";

import { FeatureSwitchesModule } from "../../common/features/feature-switches.module.js";
import { NotificationDispatchModule } from "../notifications/notification-dispatch.module.js";
import { PaymentsModule } from "../payments/payments.module.js";
import { BankTransferParentService } from "./bank-transfer-parent.service.js";
import { BankTransferSettingsService } from "./bank-transfer-settings.service.js";
import { BankTransferStaffService } from "./bank-transfer-staff.service.js";
import { BankTransfersPortalController } from "./bank-transfers-portal.controller.js";
import { BankTransferSettingsController, BankTransfersController, PublicPaymentLinksStaffController } from "./bank-transfers.controller.js";
import { ProofScanService } from "./proof-scan.service.js";
import { PublicPaymentLinksService } from "./public-payment-links.service.js";
import { PublicPaymentsController } from "./public-payments.controller.js";

// Direct Bank Transfer (issue #577, docs/direct-bank-transfer-api.md).
// StorageService is global. PaymentsModule supplies the one posting engine;
// this module owns claims, checkouts and verification, never a second ledger.
@Module({
  imports: [PaystackModule, FeatureSwitchesModule, PaymentsModule, NotificationDispatchModule],
  controllers: [BankTransferSettingsController, BankTransfersController, PublicPaymentLinksStaffController, BankTransfersPortalController, PublicPaymentsController],
  providers: [BankTransferParentService, BankTransferSettingsService, BankTransferStaffService, ProofScanService, PublicPaymentLinksService, PublicOnlinePaymentsService],
})
export class BankTransfersModule {}
