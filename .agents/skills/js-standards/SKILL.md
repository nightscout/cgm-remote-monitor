---
name: js-standards
description: Use when writing JavaScript or TypeScript, generating components, or reviewing JS/TS code.
---

# JavaScript Standards

## Language
- TypeScript strict mode, no `any`
- ESM imports (import/export), never CommonJS
- Prefer const, use let when reassignment is needed

## Framework
- React 18+ with functional components
- Next.js App Router
- Tailwind CSS

## Package manager
- pnpm only (not npm or yarn)

## Testing
- Vitest for unit/integration tests
- Playwright for E2E
- Testing Library for component tests
- No enzyme, no snapshot tests