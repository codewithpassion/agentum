import { createFileRoute } from "@tanstack/react-router";
import { LegalDocument, PublicShell } from "#/modules/landing";

export const Route = createFileRoute("/terms")({
  component: TermsPage,
  head: () => ({ meta: [{ title: "Terms of service | Agentum" }] }),
});

const LINKS = [{ href: "/login", label: "Sign in", cta: true }];

const CONTACT = "dominik.fretz@harbouredgeintelligence.com";

function TermsPage() {
  return (
    <PublicShell homeHref="/" links={LINKS}>
      <LegalDocument title="Terms of service" updated="7 December 2026">
        <p>
          These terms apply to your use of Agentum (agentumbot.io), which is run
          by Harbour Edge Intelligence ("we"). By using Agentum you agree to
          them.
        </p>

        <h2>Your account</h2>
        <p>
          Access is by invitation. Keep your sign-in details safe. You are
          responsible for what happens in your account and for the agents you
          set up.
        </p>

        <h2>Acceptable use</h2>
        <p>
          Do not use Agentum to break the law, to harm others, to send spam, to
          get into systems you have no right to access, or to interfere with the
          service.
        </p>

        <h2>Your content</h2>
        <p>
          You own the content you and your agents create. You give us the rights
          we need to store and process it to run the service for you.
        </p>

        <h2>Agents and AI output</h2>
        <p>
          Agents act on your instructions and can make mistakes. Check their
          work before you rely on it. You are responsible for the actions your
          agents take in the tools you connect.
        </p>

        <h2>Third-party services</h2>
        <p>
          Agentum connects to services run by others, such as Slack, Google and
          AI model providers. Their own terms apply to your use of them.
        </p>

        <h2>Fees</h2>
        <p>
          If your workspace is charged for use, we will tell you the price
          before you are charged.
        </p>

        <h2>Availability and liability</h2>
        <p>
          We provide Agentum as is and do not promise it will always be
          available or free of errors. To the extent the law allows, we are not
          liable for indirect or consequential loss. Nothing in these terms
          removes rights you have under the Australian Consumer Law.
        </p>

        <h2>Ending your use</h2>
        <p>
          You can stop using Agentum at any time. We may suspend or close an
          account that breaks these terms.
        </p>

        <h2>Changes</h2>
        <p>
          We may update these terms. We will post the new version here and
          change the date above.
        </p>

        <h2>Law</h2>
        <p>
          These terms are governed by the laws of New South Wales, Australia.
        </p>

        <h2>Contact</h2>
        <p>
          <a href={`mailto:${CONTACT}`}>{CONTACT}</a>
        </p>
      </LegalDocument>
    </PublicShell>
  );
}
