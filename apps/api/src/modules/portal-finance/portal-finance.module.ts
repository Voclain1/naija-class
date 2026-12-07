import { Module } from "@nestjs/common";

import { InvoicesModule } from "../invoices/invoices.module";
import { PortalInvoicePdfController } from "./portal-invoice-pdf.controller";
import { PortalBankDetailsController } from "./portal-bank-details.controller";
import { PortalBankDetailsService } from "./portal-bank-details.service";
import { PortalInvoicesController } from "./portal-invoices.controller";
import { PortalInvoicesService } from "./portal-invoices.service";

@Module({
  imports: [InvoicesModule],
  controllers: [PortalInvoicesController, PortalInvoicePdfController, PortalBankDetailsController],
  providers: [PortalInvoicesService, PortalBankDetailsService],
})
export class PortalFinanceModule {}
