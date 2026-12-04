import { redirect } from 'next/navigation';
import { changelogPath } from '@/lib/nav';

/** The roadmap is a section of the changelog page (#221); this address leads there. */
export default function RoadmapPage(): never {
  redirect(`${changelogPath}#roadmap`);
}
