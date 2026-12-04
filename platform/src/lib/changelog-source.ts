import changelogText from '../../CHANGELOG.md?raw';
import roadmapText from '../../ROADMAP.md?raw';
import { parseChangelog, parseRoadmap } from './changelog';

/**
 * The changelog and the roadmap of the site (#221), read from the two files in the repository when the module is
 * loaded. Imported as text into the build, not read from disk: a Worker has no file system.
 */
export const CHANGELOG = parseChangelog(changelogText);
export const ROADMAP = parseRoadmap(roadmapText);
