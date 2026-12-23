import { PortalInstallmentRequestsController } from "./portal-installment-requests.controller.js";
import { Module } from "@nestjs/common";

import { PaystackModule } from "../../common/paystack/paystack.module.js";
import { FeatureSwitchesModule } from "../../common/features/feature-switches.module.js";
import { PaymentsModule } from "../payments/payments.module.js";
import { PortalPaymentsController } from "./portal-payments.controller";
import { PortalPaymentsService } from "./portal-payments.service";

@Module({
  imports: [PaystackModule, PaymentsModule, FeatureSwitchesModule],
  controllers: [PortalPaymentsController, PortalInstallmentRequestsController],
  providers: [PortalPaymentsService],
})
export class PortalPaymentsModule {}
