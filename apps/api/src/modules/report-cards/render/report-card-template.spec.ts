import { describe, expect, it } from "vitest";

import type { ReportCardRenderData } from "@school-kit/types";

import { SCHOOLKIT_CARD_COLOR, esc, renderReportCardHtml, reportCardBrandColor } from "./report-card-template";

// ---------------------------------------------------------------------------
// esc() is the XSS boundary for the whole template. These tests pin its
// behaviour: it must neutralise every HTML-significant character and collapse
// nullish input to empty string. If esc() regresses, the template leaks raw
// tenant strings into the PDF DOM.
// ---------------------------------------------------------------------------
describe("esc", () => {
  it("escapes all five HTML-significant characters", () => {
    expect(esc("&")).toBe("&amp;");
    expect(esc("<")).toBe("&lt;");
    expect(esc(">")).toBe("&gt;");
    expect(esc('"')).toBe("&quot;");
    expect(esc("'")).toBe("&#39;");
  });

  it("escapes & first so emitted entities are not double-escaped", () => {
    // "<" → "&lt;" and the leading "&" of that entity must come from the input
    // "<", not be re-escaped. A naive ordering would yield "&amp;lt;".
    expect(esc("<>")).toBe("&lt;&gt;");
    expect(esc("a & b < c")).toBe("a &amp; b &lt; c");
  });

  it("neutralises a full <script> XSS payload", () => {
    const payload = "<script>alert('xss')</script>";
    const out = esc(payload);
    expect(out).not.toContain("<script>");
    expect(out).not.toContain("</script>");
    expect(out).toBe("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;");
  });

  it("collapses null and undefined to empty string", () => {
    expect(esc(null)).toBe("");
    expect(esc(undefined)).toBe("");
  });

  it("stringifies numbers", () => {
    expect(esc(0)).toBe("0");
    expect(esc(73)).toBe("73");
  });

  it("is deliberately NOT idempotent (must never be applied twice)", () => {
    // esc re-escapes the '&' it just emitted. Documenting the trap: callers
    // pass raw values exactly once.
    expect(esc(esc("<"))).toBe("&amp;lt;");
  });
});

// A realistic data fixture whose user-controlled string fields ALL carry an XSS
// payload, so the template test can assert none of them survive raw.
const PAYLOAD = "<script>alert('xss')</script>";
const UNBRANDED_OFF = {
  name: "Greenfield",
  motto: null,
  logoUrl: null,
  positionOnReportCardPdf: false,
  branded: false,
  primaryColor: null,
  logoDataUri: null,
};

function fixture(overrides: Partial<ReportCardRenderData> = {}): ReportCardRenderData {
  return {
    school: {
      name: PAYLOAD,
      motto: PAYLOAD,
      logoUrl: "schools/s1/logo.png",
      positionOnReportCardPdf: true,
      branded: true,
      primaryColor: null,
      logoDataUri: "data:image/png;base64,iVBORw0KGgo=",
    },
    academicYear: { label: "2025/2026" },
    term: { name: "First Term", startDate: "2025-09-08", endDate: "2025-12-12" },
    classArm: { name: "JSS2 A" },
    student: {
      firstName: PAYLOAD,
      middleName: PAYLOAD,
      lastName: "Adeyemi",
      admissionNumber: "ADM-001",
      gender: "Female",
      dateOfBirth: "2013-04-21",
      photoUrl: null,
    },
    rollup: {
      overallTotal: 540,
      overallAverage: 7350,
      overallPosition: 3,
      subjectsCount: 8,
      formTeacherComment: PAYLOAD,
      principalNote: PAYLOAD,
      attendance: { daysOpened: 60, present: 57, absent: 3 },
      promotionStatus: null,
      cumulative: null,
    },
    subjects: [
      {
        subjectId: "11111111-1111-1111-1111-111111111111",
        subjectName: PAYLOAD,
        totalScore: 87,
        letterGrade: "A",
        remark: "Excellent",
        subjectPosition: 1,
        subjectComment: PAYLOAD,
        components: [
          { componentId: "c1", label: "CA1", score: 18 },
          { componentId: "c2", label: "Exam", score: 69 },
        ],
        cumulativeAverage: 8233,
        cumulativeTerms: 3,
      },
    ],
    ...overrides,
  };
}

describe("renderReportCardHtml", () => {
  it("produces a complete HTML document", () => {
    const html = renderReportCardHtml(fixture());
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain("</html>");
  });

  it("escapes EVERY user-controlled field — no raw <script> survives anywhere", () => {
    const html = renderReportCardHtml(fixture());
    // The only place "<script" should never appear is as an executable tag.
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("</script>");
    // ...but the escaped form is present (proof the payload was rendered, escaped).
    expect(html).toContain("&lt;script&gt;");
  });

  it("renders the frozen rollup: average from Int hundredths, ordinal position", () => {
    const html = renderReportCardHtml(fixture());
    expect(html).toContain("73.50%"); // 7350 hundredths
    expect(html).toContain("3rd"); // overallPosition ordinal
    expect(html).toContain("ADM-001");
  });

  it("formats subject totals, grades and per-component scores", () => {
    const html = renderReportCardHtml(fixture());
    expect(html).toContain("CA1");
    expect(html).toContain("Exam");
    expect(html).toContain(">87<"); // subject total
    expect(html).toContain("1st"); // subject position
  });

  it("renders nullable fields as the em-dash placeholder, never 'null'", () => {
    const html = renderReportCardHtml(
      fixture({
        rollup: {
          overallTotal: null,
          overallAverage: null,
          overallPosition: null,
          subjectsCount: null,
          formTeacherComment: null,
          principalNote: null,
          attendance: null,
          promotionStatus: null,
          cumulative: null,
        },
      }),
    );
    expect(html).not.toContain("null");
    expect(html).not.toContain("undefined");
    expect(html).toContain("—");
  });

  it("omits the logo img tag when logoUrl is null", () => {
    const html = renderReportCardHtml(
      fixture({ school: { ...UNBRANDED_OFF, positionOnReportCardPdf: true, branded: true } }),
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("class=\"motto\"");
  });

  // ---- Plans (2026-10-11, plans.md D5) -----------------------------------

  it("a branded card shows the school's logo and colour, and no SchoolKit footer", () => {
    const html = renderReportCardHtml(
      fixture({ school: { ...fixture().school, name: "Greenfield", primaryColor: "#7a1f5c" } }),
    );
    expect(html).toContain('<img class="logo" src="data:image/png;base64,iVBORw0KGgo="');
    expect(html).toContain("#7a1f5c");
    expect(html).not.toContain(SCHOOLKIT_CARD_COLOR);
    expect(html).not.toContain("Report card by SchoolKit");
  });

  it("a Free card keeps the school's logo and identity with the standard colour and attribution", () => {
    const html = renderReportCardHtml(
      fixture({
        school: { ...UNBRANDED_OFF, positionOnReportCardPdf: true, primaryColor: "#7a1f5c", logoDataUri: "data:image/png;base64,AAAA" },
      }),
    );
    expect(html).toContain('<img class="logo"');
    expect(html).not.toContain("#7a1f5c");
    expect(html).toContain(SCHOOLKIT_CARD_COLOR);
    expect(html).toContain("Report card by SchoolKit · schoolkit.ng");
    expect(html).toContain("Greenfield");
  });

  it("uses only a plain #rrggbb colour, so a stored value cannot break out of the CSS", () => {
    expect(reportCardBrandColor("#0a0B0c")).toBe("#0a0B0c");
    expect(reportCardBrandColor("red; } body { display:none")).toBe("#14532d");
    expect(reportCardBrandColor(null)).toBe("#14532d");
  });

  // ---- Phase 8 / CP6a -----------------------------------------------------

  it("drops position ENTIRELY when the school keeps it off paper — box, column header and cells", () => {
    const on = renderReportCardHtml(fixture());
    expect(on).toContain("Position in Class");
    expect(on).toContain("<th>Pos.</th>");

    const off = renderReportCardHtml(
      fixture({ school: { ...UNBRANDED_OFF, branded: true } }),
    );
    expect(off).not.toContain("Position in Class");
    expect(off).not.toContain("Pos.");
    expect(off).not.toContain('class="pos"');
    expect(off).not.toContain("3rd"); // overall position
    expect(off).not.toContain("1st"); // subject position
  });

  it("prints attendance as days present out of days opened, with the absences", () => {
    const html = renderReportCardHtml(fixture());
    expect(html).toContain("57 of 60 days");
    expect(html).toContain("School opened 60 days this term. Present 57, absent 3.");
  });

  it("prints NO attendance at all when the arm was never marked — never '0 of 0'", () => {
    const base = fixture();
    const html = renderReportCardHtml(fixture({ rollup: { ...base.rollup, attendance: null } }));
    expect(html).not.toContain("Attendance");
    expect(html).not.toContain("School opened");
    expect(html).not.toContain("0 of 0");
  });

  it("prints the promotion status in words on a final-term card, and nothing on any other", () => {
    const base = fixture();
    expect(renderReportCardHtml(base)).not.toContain("Promotion status");

    const html = renderReportCardHtml(fixture({ rollup: { ...base.rollup, promotionStatus: "PROMOTED_ON_TRIAL" } }));
    expect(html).toContain("Promotion status");
    expect(html).toContain("Promoted on trial");
  });

  // ---- Phase 8c / CP5a — cumulative results --------------------------------

  it("a final-term card shows the year's average per subject, the cumulative average with its term count, and the position", () => {
    const base = fixture();
    const html = renderReportCardHtml(
      fixture({ rollup: { ...base.rollup, cumulative: { average: 7850, terms: 2, position: 4 } } }),
    );
    expect(html).toContain("Cum. Avg");
    expect(html).toContain(">82.33<"); // the subject's year average
    expect(html).toContain("Cumulative Average (2 terms)");
    expect(html).toContain("78.50%");
    expect(html).toContain("Cumulative Position");
    expect(html).toContain("4th");
  });

  it("no cumulative block on any other term, and no cumulative position when the school keeps position off paper", () => {
    expect(renderReportCardHtml(fixture())).not.toContain("Cum");

    const base = fixture();
    const html = renderReportCardHtml(
      fixture({
        school: { ...base.school, positionOnReportCardPdf: false },
        rollup: { ...base.rollup, cumulative: { average: 7850, terms: 3, position: 4 } },
      }),
    );
    expect(html).toContain("Cumulative Average (3 terms)");
    expect(html).not.toContain("Cumulative Position");
  });
});

describe("complete standard report", () => {
  it("prints domains, key, signature spaces and dates on Free, with no invented observations", () => {
    const html = renderReportCardHtml(fixture({ school: UNBRANDED_OFF, classSize: 24, gradeKey: [{letter:"A",minScore:70,maxScore:100,remark:"Excellent"}], nextTermDate:"2027-01-11", issuedOn:"2026-12-15" }));
    for (const field of ["Character and attitude", "Practical skills", "Punctuality", "Handwriting", "Rating / 5", "Not recorded", "Signature / stamp", "Students in Class", "Grading key (the same grades as the gradebook):", "11 Jan 2027", "15 Dec 2026"]) expect(html).toContain(field);
    expect(html).not.toContain("Additional school information");
  });
  it("escapes new text fields and paid design content; never loads arbitrary image URLs", () => {
    const base = fixture();
    const html = renderReportCardHtml(fixture({
      school: { ...base.school, address: PAYLOAD, email: PAYLOAD, logoDataUri: 'https://example.test/track', design: {template:"classic",font:"serif",color:"#123456",watermark:PAYLOAD,customFields:[]} },
      student: { ...base.student, photoDataUri: 'data:image/svg+xml;base64,PHN2Zz4=' },
      profile: { level:"PRIMARY",affective:{Honesty:5},psychomotor:{},nextTermDate:null,teacherName:PAYLOAD,headName:PAYLOAD,customFields:[{key:"house",label:PAYLOAD,value:PAYLOAD}] },
    }));
    expect(html).not.toContain("<script>"); expect(html).not.toContain("https://example.test/track"); expect(html).not.toContain("data:image/svg");
    expect(html).toContain("template-classic"); expect(html).toContain("#123456"); expect(html).toContain("Georgia"); expect(html).toContain("Additional school information"); expect(html).toContain("Head teacher");
  });
});

it("keeps custom light colours readable instead of printing white text on white", () => {
  const base = fixture();
  const html = renderReportCardHtml(fixture({school:{...base.school,design:{template:"standard",color:"#ffffff",font:"sans",watermark:"",customFields:[]}}}));
  expect(html).toContain("background: #ffffff; color: #13262e;");
});
