# Specs

Written and maintained by humans. The AI may read these files but must not edit them.

## Reading order
1. [vision.md](vision.md): why this exists and who it's for
2. [platform.md](platform.md): how the platform works as a whole
3. [roadmap.md](roadmap.md): what gets built, in which order
4. [features/](features/): one file per feature

## If documents conflict
Don't guess. Log the conflict in `ai-notes/spec-questions.md`.

## How binding each folder is
- **`vision.md`, `platform.md`, `roadmap.md`, `features/`:** Requirements.
- **`mockups/`:** Binding for layout, content, and hierarchy. Exact sizes and spacing are up to the AI, and so is the visual style unless `platform.md` defines it. Don't copy the imperfections of a hand drawing.
- **`notes/`:** Ideas and research for context only. Not requirements unless a spec adopts them.

## Conventions for spec authors
- Copy [features/_TEMPLATE.md](features/_TEMPLATE.md) for each new feature and give it the next free ID, such as `F-002-profile.md`.
- Name mockups `F-001-login-desktop.png`, using the feature's ID, the name, and the screen size or state.
- Make acceptance criteria testable.
- State each fact in one place and link to it from elsewhere.
- Add a one-line reason next to any rule that might otherwise look like a mistake.
