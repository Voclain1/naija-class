import { Controller } from "@nestjs/common";

// #630: health records are owner/admin/health-officer only and are excluded
// from the parent portal. The former guardian health, vaccination-document
// and sickbay-visit portal routes were removed here; this empty controller
// remains only so module wiring does not change in the same PR. Sickbay
// sent-home guardian notifications (SMS/push, no health detail) are
// unaffected — see sickbay.service.ts.
@Controller("portal")
export class PortalHealthController {}
