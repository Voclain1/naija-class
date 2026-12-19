import { ScrollView, StyleSheet } from "react-native";
import { Redirect, Stack, useRouter } from "expo-router";

import { useSession } from "../../src/lib/auth/session";
import { spacing } from "../../src/theme/tokens";
import { Body, Card, Heading, Screen } from "../../src/components/ui";
import { ListRow } from "../../src/components/layout";

// Fees are not a student surface (2026-12-19 audit decision).
//
// This route used to list the child's own invoices read-only. It no longer
// fetches or shows any fee figure: balances belong to the parent/guardian
// surface, where paying also lives, and a child should not carry an
// outstanding balance around school on a phone. The route itself stays so an
// old link or a cached menu lands on this plain explanation instead of a
// dead end. The read-only GET /student-portal/me/fees API is unchanged for
// compatibility; removing it is a separate, maintainer-approved contract
// change. Health records are likewise never a student surface (#630).

export default function MyFeesScreen() {
  const { status, principal } = useSession();
  const router = useRouter();

  if (status === "locked") return <Redirect href="/unlock" />;
  if (status === "guest") return <Redirect href="/login" />;
  if (status === "authenticated" && principal !== "student") {
    return <Redirect href="/students" />;
  }

  return (
    <Screen>
      <Stack.Screen options={{ headerShown: true, title: "School fees" }} />
      <ScrollView contentContainerStyle={styles.content}>
        <Card>
          <Heading>Fees are for your parent or guardian</Heading>
          <Body muted>
            School fees, balances and payments are in your parent or
            guardian&apos;s SchoolKit account, not yours. If you have a
            question about fees, ask them or ask the school office.
          </Body>
        </Card>
        <ListRow
          icon="help-circle-outline"
          title="Help"
          subtitle="Talk to someone, or call the school"
          onPress={() => router.push("/me/help")}
        />
        <ListRow
          icon="home-outline"
          title="Back to my home"
          subtitle="Timetable, homework, results and announcements"
          onPress={() => router.push("/me")}
        />
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.md, gap: spacing.md },
});
