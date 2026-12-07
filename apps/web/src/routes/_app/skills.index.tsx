import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import { ImportGithubForm } from "#/components/skills/import-github-form.tsx";
import { SkillNewForm } from "#/components/skills/skill-new-form.tsx";
import { SkillsList } from "#/components/skills/skills-list.tsx";
import { Button } from "#/components/ui/button.tsx";
import { getTrpc } from "#/integrations/trpc/client";
import { loadOrLogin } from "#/integrations/trpc/load-or-login";

export const PAGE_HEADING = "Skills";

export const Route = createFileRoute("/_app/skills/")({
  loader: async () =>
    loadOrLogin(async () => {
      const trpc = getTrpc();
      const [skills, assignments, proposals, agents] = await Promise.all([
        trpc.skillStore.list.query(),
        trpc.skillStore.assignments.query(),
        trpc.skillStore.proposals.query(),
        trpc.agents.list.query({ includeArchived: true }),
      ]);
      return { agents, assignments, proposals, skills };
    }),
  component: SkillsIndex,
});

function SkillsIndex() {
  const { agents, assignments, proposals, skills } = Route.useLoaderData();
  const router = useRouter();

  const agentNames = useMemo(
    () => new Map(agents.map((agent) => [agent.id, agent.name])),
    [agents]
  );

  const refresh = useCallback(() => router.invalidate(), [router]);
  // A new skill or version opens on its own page, where it can be assigned to agents.
  const openSkill = useCallback(
    (skillId: string) =>
      router.navigate({ params: { skillId }, to: "/skills/$skillId" }),
    [router]
  );
  // On phones the list comes first and the three add forms wait behind one button.
  const [adding, setAdding] = useState(false);
  const toggleAdding = useCallback(() => setAdding((open) => !open), []);

  return (
    <section className="mx-auto flex max-w-3xl flex-col gap-8">
      <h1 className="font-heading text-3xl text-foreground">{PAGE_HEADING}</h1>
      <Button
        aria-controls="skills-add-forms"
        aria-expanded={adding}
        className="md:hidden"
        data-testid="skills-add-toggle"
        onClick={toggleAdding}
        type="button"
        variant="outline"
      >
        {adding ? "Hide forms" : "Add skill"}
      </Button>
      <div
        className={`${adding ? "flex" : "hidden"} flex-col gap-8 md:flex`}
        id="skills-add-forms"
      >
        <SkillNewForm onDone={openSkill} />
        <ImportGithubForm onDone={refresh} />
      </div>
      <SkillsList
        agentNames={agentNames}
        assignments={assignments}
        proposals={proposals}
        skills={skills}
      />
    </section>
  );
}
