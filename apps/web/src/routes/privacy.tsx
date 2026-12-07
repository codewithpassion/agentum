import { createFileRoute } from "@tanstack/react-router";
import { LegalDocument, PublicShell } from "#/modules/landing";

export const Route = createFileRoute("/privacy")({
  component: PrivacyPage,
  head: () => ({ meta: [{ title: "Privacy policy | Agentum" }] }),
});

const LINKS = [{ href: "/login", label: "Sign in", cta: true }];

const CONTACT = "dominik.fretz@harbouredgeintelligence.com";

function PrivacyPage() {
  return (
    <PublicShell homeHref="/" links={LINKS}>
      <LegalDocument title="Privacy policy" updated="7 December 2026">
        <p>
          Agentum (agentumbot.io) is run by Harbour Edge Intelligence ("we").
          This policy says what we collect, why, and who else handles it. We
          follow the Australian Privacy Principles in the Privacy Act 1988
          (Cth).
        </p>

        <h2>What we collect</h2>
        <ul>
          <li>
            Account details: your name, email address and profile picture. These
            come from you or from the sign-in provider you choose, such as
            Google.
          </li>
          <li>
            Workspace content: the messages, files, instructions and results you
            and your agents create in Agentum.
          </li>
          <li>
            Connection details: tokens for the tools you connect, such as Slack
            or Google. We store them encrypted and use them only to do what you
            ask.
          </li>
          <li>
            Usage and technical data: request logs, IP addresses, browser type
            and spend records. We use them to run, secure and bill the service.
          </li>
        </ul>

        <h2>How we use it</h2>
        <p>
          We use your information to provide Agentum, to run the agents you set
          up, to keep accounts secure, to answer support requests and to tell
          you about changes to the service. We do not sell your information and
          we do not use your workspace content to train AI models.
        </p>

        <h2>Who else handles it</h2>
        <p>We use these service providers to run Agentum:</p>
        <ul>
          <li>Clerk, for sign-in and accounts.</li>
          <li>Cloudflare, for hosting and storage.</li>
          <li>
            AI model providers, such as Anthropic, OpenAI and OpenRouter, which
            process the prompts your agents send.
          </li>
          <li>
            The tools you connect, such as Slack and Google, when an agent acts
            in them for you.
          </li>
        </ul>
        <p>
          Some of these providers store data outside Australia, including in the
          United States. We disclose information to others only when the law
          requires it.
        </p>

        <h2>Google user data</h2>
        <p>
          When you sign in with Google, we receive your name, email address and
          profile picture. We use them only to create your account and sign you
          in. Our use of information received from Google APIs follows the{" "}
          <a
            href="https://developers.google.com/terms/api-services-user-data-policy"
            rel="noopener noreferrer"
            target="_blank"
          >
            Google API Services User Data Policy
          </a>
          , including the Limited Use requirements.
        </p>

        <h2>Keeping and deleting data</h2>
        <p>
          We keep your data while your account is active. You can ask us to see,
          correct or delete your personal information. When you delete your
          account, we delete your data within 30 days, except where the law
          requires us to keep it.
        </p>

        <h2>Contact</h2>
        <p>
          Questions or complaints: <a href={`mailto:${CONTACT}`}>{CONTACT}</a>.
          If you are not satisfied with our answer, you can complain to the
          Office of the Australian Information Commissioner (
          <a
            href="https://www.oaic.gov.au"
            rel="noopener noreferrer"
            target="_blank"
          >
            oaic.gov.au
          </a>
          ).
        </p>
      </LegalDocument>
    </PublicShell>
  );
}
