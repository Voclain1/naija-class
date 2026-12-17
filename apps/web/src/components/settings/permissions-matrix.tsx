import { PERMISSIONS_MATRIX } from "@/lib/staff/role-labels";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

/** Plain-language "who can do what" (#626), shown before anyone is invited. */
export function PermissionsMatrix() {
  return (
    <section className="flex flex-col gap-3" aria-label="Who can do what">
      <div>
        <h2 className="text-sm font-medium uppercase tracking-wide text-muted-foreground">Who can do what</h2>
        <p className="text-sm text-muted-foreground">
          Check this before you invite someone. Principal and Head Teacher are extra duties given
          alongside a main role — for example, a Teacher who is also Head Teacher.
        </p>
      </div>
      <div className="overflow-hidden rounded-md border">
        <Table stackOnMobile>
          <TableHeader>
            <TableRow><TableHead>Job</TableHead><TableHead>Can do</TableHead><TableHead>Cannot do</TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {PERMISSIONS_MATRIX.map((row) => (
              <TableRow key={row.job}>
                <TableCell className="font-medium">{row.job}</TableCell>
                <TableCell>{row.can}</TableCell>
                <TableCell className="text-muted-foreground">{row.cannot}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}
