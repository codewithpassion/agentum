import type { ReactNode } from "react";

/** A long-form text page (privacy policy, terms) inside the public shell. */
export function LegalDocument({
  children,
  title,
  updated,
}: {
  children: ReactNode;
  title: string;
  updated: string;
}) {
  return (
    <main className="df-section" style={{ paddingTop: "9rem" }}>
      <article className="df-container">
        <div className="df-narrow df-legal">
          <h1 className="df-h1">{title}</h1>
          <p className="df-body">Last updated: {updated}</p>
          {children}
        </div>
      </article>
    </main>
  );
}
