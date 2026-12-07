# Invoice downloads (PDF and zip)

Staff and parents can download invoices as PDFs, one at a time or as a zip.
Nothing is stored: each PDF is built on request from the invoice's frozen
snapshot, like the receipt PDF (`payments/receipt-pdf.ts`), by a
dependency-free renderer (`invoices/invoice-pdf.ts`, standard Helvetica,
paginated). Zips are built by `invoices/zip.ts` (no zip dependency).

## Endpoints

| Who | Endpoint | Guard |
|---|---|---|
| Staff, one | `GET /invoices/:id/pdf` | `invoice.read`, school-scoped |
| Staff, bulk | `POST /invoices/bulk-pdf` `{ invoiceIds }` (1-500) | `invoice.read`; one `invoice.bulk-download` audit row (count only) |
| Parent, one | `GET /portal/students/:studentId/invoices/:invoiceId/invoice.pdf` | guardian linked to the student; invoice belongs to that student; never a DRAFT |
| Parent, all | `GET /portal/students/:studentId/invoices.zip` | same link check; issued invoices only, cancelled history excluded |

Every id is scoped by school (and by student for parents). A missing id,
another school's and another child's all answer 404. One bad id fails the whole
zip rather than silently dropping a file. Above 500 invoices the API answers 413
`TOO_MANY_INVOICES`. Parent routes are throttled (30 PDFs / 10 zips a minute).

## Decisions

- **In-process, not queued.** An invoice PDF is a few KB of text; 500 render in
  milliseconds. A render-worker job would add a queue, storage and polling for
  no gain. Revisit if invoices ever embed images.
- **Bulk takes ids, not filters.** The web page resolves "all matching" through
  the existing list endpoint, so the filter logic (search, status, term) lives in
  one place.
- **Money.** The PDF formats kobo the API already computed; nothing is
  calculated in the browser. The balance is `totalDue - totalPaid` at download.
- **Student portal** (the child's own login) has no invoice download yet.
- **Mobile app** (parents): each non-draft invoice card has **Download or share invoice PDF**,
  and a child with more than one invoice has **Download all invoices (zip)**. Both use the
  same guardian endpoints as the portal, fetched to the private cache with the guardian's
  bearer token and handed to the share sheet (`mobile/src/lib/payments/guardian-file.ts`,
  shared with receipts). Staff mobile has no invoice download.

## Tests

`invoices/zip.spec.ts` (round trip, CRC, real `unzip -t`),
`invoice-pdf.spec.ts`, `invoice-pdf.service.spec.ts` (scoping, drafts, audit,
cap), `portal-finance/portal-invoice-pdf.controller.spec.ts` (link check), and
the portal proxy spec. Database-backed RLS coverage is the repo's existing
specs; these new specs fake the tenant client.
