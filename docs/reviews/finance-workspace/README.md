# Finance 2.0 reconciliation

Base `f23d7b0243c5b8ec26f2a6409458692b877115d6`.

| PR | Head | Disposition |
|---|---|---|
| #586 | `00e4f1d54797e866e4e0e3ac0c64a2952e03e21e` | Its target was the former Finance action wrapper. The current rounded navigation owns its own layout. This branch bounds and wraps the current actions without touching the shared SectionTabs. Supersede after verified navigation coverage. |
| #587 | `9ebbbfc89f962e55133b7d996ddb73903a64b3e2` | Prototype and audit. Retain as a design reference. Once the maintainer accepts the live replacement, closing the draft avoids merging prototype artifacts and an outdated global handoff. |
| #589 | `b329f529eb87b36b262f1561ca9b43110c5c2f5d` | Port the Finance layout fixes and invoice hierarchy into current main. Shared guardian checkout and CI changes require separate ownership review. Do not close while those changes remain unreviewed. |

## Feature preservation

| Workspace | Preserved implementation | Candidate review |
|---|---|---|
| Overview | Server totals, term filter, class collection, unapplied and pending amounts, student ledger search, exports | Shrinkable chart and collection grid, bounded tooltip and touch/mouse point selection. |
| Invoices and debtors | Register filters, selection, export, reminders, charge runs, invoice lifecycle and history actions | Finance-local table regions with keyboard access and mobile wrapping. |
| Individual invoice | Statement figures, PDF, ledger anchors, record payment, receipts, reversal, instalments, payment link lifecycle, cancellation, historical regeneration and related records | Summary and sections regroup existing controls. Preserve API calls, financial expressions, and authorization gates. |
| Transfer queue and review | Private evidence, state and eligibility, approval, rejection, allocation and replacement, and receipt recovery | Bound the form, long bank references and native date input. |
| Payments, reminder runs and proposals | Record and callback flows, consent, targeting, saved campaign and audit outcomes | Bound reminder scheduling input. Other flows remain on existing components. |
| Fees, expenses, charges, discounts, payroll and payment settings | Existing forms, confirmation, permission gates and server workflows | Keep route shell and current flows. Check separately where fixture data cannot populate nested states. |

The fixture replay starts from the existing Finance mock. Unimplemented fixture reads return errors deliberately. A viewport check on a route shell or error state does not exercise the populated workflow. No approvals, payments, receipts or reminders are posted by this replay.

```sh
python3 docs/reviews/finance-workspace/check.py /tmp/finance-after
```

Workspace server default for the check is `http://127.0.0.1:53001`. Use `--before` against an isolated baseline app to capture the comparison.
