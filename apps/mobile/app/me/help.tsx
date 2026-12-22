import { ScrollView, StyleSheet } from "react-native";
import { Redirect, Stack, useRouter } from "expo-router";
import { useQuery } from "@tanstack/react-query";

import { getStudentMe } from "../../src/lib/api/student-portal";
import { queryKeys } from "../../src/lib/query/keys";
import { useSession } from "../../src/lib/auth/session";
import { spacing } from "../../src/theme/tokens";
import { Body, Button, Card, Heading, Notice, Screen } from "../../src/components/ui";
import { ListRow, SectionHeader } from "../../src/components/layout";
import { CallSchool } from "../../src/components/call-school";

// Help and safeguarding for a student (2026-12-19 standard-student-app audit).
//
// What this screen deliberately is NOT: a report form. There is no
// student-report endpoint, no designated-safeguarding-lead routing, and no
// moderation/retention policy behind one yet (phase-6.md D11 refuses general
// student messaging for exactly that duty-of-care reason). A form that
// accepted a child's disclosure into nowhere would be worse than none — it
// would teach them they had told someone when they had not. Building the
// reporting route is a maintainer/safeguarding decision with backend work;
// until then this screen does the honest, useful thing: it tells the child
// who to tell, in plain words, and puts the school's own number one tap away
// when the school has one on file.
//
// It also renders when the school has NO phone on file. CallSchool hides
// itself in that case (a dead button helps nobody), but the guidance below
// must not disappear with it — previously a school without a number left a
// student with no help surface at all.

export default function MyHelpScreen() {
  const { status, principal, school: sessionSchool } = useSession();
  const router = useRouter();

  // The session school is in memory from sign-in; /me refreshes it (and is
  // already cached by the home screen). Either source is fine for a phone
  // number — the guidance renders regardless of whether this resolves.
  const meQuery = useQuery({
    queryKey: queryKeys.me,
    queryFn: getStudentMe,
    enabled: status === "authenticated" && principal === "student",
  });

  if (status === "locked") return <Redirect href="/unlock" />;
  if (status === "guest") return <Redirect href="/login" />;
  if (status === "authenticated" && principal !== "student") {
    return <Redirect href="/students" />;
  }

  const school = meQuery.data?.school ?? sessionSchool;
  const phone = school?.phone ?? null;

  return (
    <Screen>
      <Stack.Screen options={{ headerShown: true, title: "Help" }} />
      <ScrollView contentContainerStyle={styles.content}>
        <Notice tone="info">
          If you feel unsafe, or someone is hurting or frightening you, tell a
          grown-up you trust straight away — a teacher, your parent or
          guardian, or another adult at school. You will not be in trouble for
          telling.
        </Notice>

        <SectionHeader title="Talk to someone" />
        <Card style={styles.card}>
          <Heading>At school</Heading>
          <Body muted>
            Tell your class teacher, the head teacher, or any member of staff
            you trust. If the first person does not help, tell another one.
            Keep telling until someone listens.
          </Body>
          <Heading>At home</Heading>
          <Body muted>
            Tell your parent or guardian. If you cannot tell someone at home,
            tell someone at school instead.
          </Body>
          <Heading>If someone is in danger now</Heading>
          <Body muted>
            Go to a safe place with other people and ask an adult nearby for
            help straight away.
          </Body>
        </Card>

        <SectionHeader title="Call your school" />
        {phone ? (
          <>
            <Body muted>
              This calls {school?.name ?? "your school"}&apos;s office number:{" "}
              {phone}
            </Body>
            <CallSchool phone={phone} variant="primary" />
          </>
        ) : meQuery.isError && !school ? (
          <Card style={styles.card}>
            <Body muted>
              We could not load your school&apos;s phone number just now.
              That does not mean your school has no number. Check your
              connection and try again, or ask at the school office.
            </Body>
            <Button title="Try again" variant="secondary" onPress={() => void meQuery.refetch()} />
          </Card>
        ) : (
          <Card style={styles.card}>
            <Body muted>
              Your school has not put a phone number in SchoolKit yet. Ask at
              the school office, or ask your parent or guardian to contact the
              school.
            </Body>
          </Card>
        )}

        <SectionHeader title="If the app is not working" />
        <Card style={styles.card}>
          <Heading>A page will not load</Heading>
          <Body muted>
            Check your connection, then pull the page down to try again. If
            it still will not load, it is not your fault — tell your class
            teacher or the school office what page you were on.
          </Body>
          <Heading>You cannot sign in</Heading>
          <Body muted>
            You need your admission number, your school code and your
            password. If you have forgotten your password, use
            &quot;Forgot password&quot; on the sign-in page. If that does
            not work, ask the school office — do not ask another student to
            sign in for you.
          </Body>
          <Heading>Something looks wrong</Heading>
          <Body muted>
            If your timetable, homework, attendance or results look wrong or
            empty when they should not be, tell your class teacher. The app
            only shows what your school put in — only the school can fix it.
          </Body>
        </Card>

        <SectionHeader title="About this app" />
        <Card style={styles.card}>
          <Body muted>
            SchoolKit shows your timetable, homework, results, attendance and
            messages from your school. It does not show school fees or health
            records — those are in your parent or guardian&apos;s account and
            with the school office.
          </Body>
          <Body muted>
            Nobody from SchoolKit will ask for your password. Do not share it
            with anyone, even someone who says they are a teacher.
          </Body>
        </Card>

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
  card: { gap: spacing.sm },
});
