import { Module } from "@nestjs/common";

import { InvoicePdfService } from "../invoices/invoice-pdf.service.js";
import { PortalInvoicePdfController } from "./portal-invoice-pdf.controller";
import { PortalBankDetailsController } from "./portal-bank-details.controller";
import { PortalBankDetailsService } from "./portal-bank-details.service";
import { PortalInvoicesController } from "./portal-invoices.controller";
import { PortalInvoicesService } from "./portal-invoices.service";

@Module({
  controllers: [PortalInvoicesController, PortalInvoicePdfController, PortalBankDetailsController],
  // InvoicePdfService has no dependencies, so it is provided here rather than by importing the whole
  // InvoicesModule (which needs config, payments and AI wiring a parent-facing module has no use for).
  providers: [PortalInvoicesService, PortalBankDetailsService, InvoicePdfService],
})
export class PortalFinanceModule {}
