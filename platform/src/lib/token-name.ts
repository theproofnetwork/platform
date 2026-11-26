/**
 * The longest API token name, in UTF-16 code units as JavaScript counts a
 * string's length: Better Auth's API-key plugin refuses longer names
 * (`maximumNameLength`, set to this in `server/better-auth.ts`). A longer name
 * once reached the plugin and came back as a 500 (issues #12, #48).
 */
export const TOKEN_NAME_MAX = 32;
