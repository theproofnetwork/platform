import { CONTACT_EMAIL } from '@/lib/contact';

/** `text` with each `CONTACT_EMAIL` in it as a mail link, for messages such as `NOT_ADMITTED`. */
export function ContactText({ text }: { text: string }) {
  const parts = text.split(CONTACT_EMAIL);
  return (
    <>
      {parts.map((part, i) => (
        <span key={i}>
          {part}
          {i < parts.length - 1 && (
            <a href={`mailto:${CONTACT_EMAIL}`} className="underline">
              {CONTACT_EMAIL}
            </a>
          )}
        </span>
      ))}
    </>
  );
}
