# Contributing

The goal is to build software that is correct, simple, reliable, and easy to maintain. Every contribution should leave the codebase in a better state than it found it.

These guidelines are principles, not mechanical rules. Exercise judgment and prioritize the long-term health of the project.

## Core principles

- **Prefer conventional solutions.** Use established patterns, standard libraries, native capabilities, and idiomatic language features before introducing custom solutions.
- **Keep things simple.** Choose the simplest solution that adequately solves the problem. Complexity must justify its existence.
- **Prioritize readability.** Code is read more often than it is written. Favor clarity over cleverness.
- **Be consistent.** Follow established project conventions unless there is a compelling reason to improve them.
- **Be pragmatic.** Engineering principles are tools, not objectives. Do not sacrifice clarity or correctness to satisfy a design pattern.
- **Solve actual problems.** Do not invent requirements or build infrastructure for hypothetical future needs.

## Code quality

Write code that another developer can understand, modify, and debug without extensive prior knowledge of the implementation.

- Use meaningful, precise names that reflect the domain.
- Make control flow and data flow easy to follow.
- Prefer explicit behavior over hidden side effects.
- Keep related logic together and unrelated concerns separate.
- Avoid unnecessary indirection, wrappers, adapters, and abstractions.
- Remove obsolete code, unused dependencies, and redundant implementations.
- Address underlying problems rather than masking their symptoms.
- Avoid silent failures and misleading fallback behavior.

Shorter code is not necessarily better code. Neither line count nor the number of functions, files, or classes is a meaningful measure of quality on its own.

## Architecture and design

Architecture should emerge from the needs of the project, not from a desire to apply particular patterns.

- Model the problem domain before choosing implementation details.
- Establish clear responsibilities, ownership, and boundaries.
- Introduce abstractions when they solve a demonstrated problem.
- Prefer cohesive modules over artificial fragmentation.
- Avoid coupling unrelated components through shared state or implementation details.
- Maintain a single authoritative source of truth where practical.
- Prefer composition where it improves clarity and flexibility.
- Use the capabilities of the underlying language, framework, and platform instead of reinventing them.

A straightforward function is preferable to an unnecessary framework. A large, cohesive module is preferable to several artificially separated ones.

Do not confuse extensibility with maintainability. Software does not need to accommodate every conceivable future requirement.

## Dependencies

Every dependency introduces maintenance, compatibility, security, and operational costs.

Before introducing one, consider:

- Whether existing dependencies or native capabilities already solve the problem.
- Whether the dependency provides sufficient value to justify its cost.
- Its maintenance status, stability, security, and compatibility.
- Whether it introduces unnecessary complexity or coupling.

Avoid both dependency bloat and unnecessary reinvention. Use established libraries when they provide a demonstrably better solution.

## Reliability and correctness

Correctness takes precedence over convenience, elegance, and speculative optimization.

- Validate data at appropriate system boundaries.
- Handle errors deliberately and provide actionable diagnostics.
- Consider edge cases, resource lifecycles, and failure scenarios.
- Avoid assumptions about execution order, timing, or external state.
- Preserve existing behavior unless changing it is intentional.
- Make failures observable and understandable.

A solution that works under ideal conditions is not necessarily a reliable solution.

## Performance

Performance matters, but optimization should be proportional to actual requirements.

- Avoid obviously wasteful operations.
- Prefer efficient algorithms and appropriate data structures.
- Avoid redundant computation, unnecessary allocations, and excessive polling.
- Measure before introducing complex optimizations.
- Verify that optimizations produce meaningful improvements.

Do not trade maintainability for speculative performance gains.

## Testing

Tests should establish confidence in the software, not merely increase coverage statistics.

- Test observable behavior rather than implementation details.
- Cover important edge cases and failure scenarios.
- Add regression tests for meaningful bug fixes where practical.
- Keep tests deterministic, understandable, and maintainable.
- Use integration tests where correctness depends on interactions between components.
- Avoid excessive mocking that conceals actual integration problems.

A test should fail when something meaningful breaks, not simply because the implementation changes.

## Documentation

Documentation should be concise, accurate, and purposeful.

- The `README.md` should explain what the project does, how to get started, and essential operations.
- An `ARCHITECTURE.md`, where warranted, should describe major components, boundaries, and non-obvious design decisions.
- Code comments should explain intent, constraints, trade-offs, and genuinely non-obvious behavior.
- Public interfaces should document important contracts and expectations.
- Documentation should be updated when the behavior it describes changes.

Do not explain what is already obvious from the code. Do not duplicate information unnecessarily. Prefer improving unclear code over compensating for it with extensive comments.

## Refactoring

Refactoring should produce tangible improvements, not merely rearrange code.

Good reasons to refactor include:

- Improving correctness, clarity, or reliability.
- Removing unnecessary complexity or duplication.
- Establishing clearer ownership and boundaries.
- Reducing coupling or maintenance costs.
- Replacing custom workarounds with supported, conventional solutions.

Do not refactor solely to reduce line counts, introduce fashionable patterns, or impose personal stylistic preferences.

Preserve existing functionality and verify that the resulting implementation is genuinely better.

## Submitting changes

Keep contributions focused, understandable, and reviewable.

- Understand the existing implementation before changing it.
- Investigate the root cause of a problem.
- Keep unrelated changes separate.
- Follow existing formatting, linting, and naming conventions.
- Run relevant tests and validation checks.
- Update affected documentation.
- Explain what changed, why it changed, and any important trade-offs or limitations.

Discuss significant architectural changes, breaking changes, and substantial new dependencies before investing heavily in their implementation.

## Constructive collaboration

Behind every contribution is a person with their own experience, limitations, circumstances, and perspective. Treat them accordingly.

- **Assume good intentions.** Mistakes, misunderstandings, and disagreements are not evidence of incompetence or malice.
- **Be direct without being dismissive.** Honesty does not require hostility, and kindness does not require agreement.
- **Criticize ideas and implementations, not people.** Technical disagreement is healthy; personal attacks are not.
- **Be patient.** What is obvious to you may not be obvious to someone else. Everyone was a beginner once.
- **Be humble.** Experience does not make you infallible. Be willing to question your assumptions, acknowledge mistakes, and change your mind.
- **Respect other people's time.** Communicate clearly, provide sufficient context, and do not expect immediate responses or unlimited availability.
- **Help rather than belittle.** Sharing knowledge is more valuable than demonstrating superiority.
- **Do not mistake bluntness for competence.** Being technically correct does not excuse being unnecessarily unpleasant.

Hold the code to high standards without holding people to impossible ones. Empathy and technical rigor are complementary, not competing values.

Nobody should have to develop a thick skin to contribute to good software.

## Code review

Review the code, not the person who wrote it.

Feedback should be specific, constructive, and supported by evidence. Distinguish between:

- Correctness, security, and reliability problems.
- Maintainability and architectural concerns.
- Worthwhile simplifications.
- Optional improvements and stylistic preferences.

Explain why a change is needed rather than merely prescribing a different implementation. Where practical, suggest a simpler or more robust alternative.

Existing code should not be preserved merely because it already exists, nor replaced merely because a different approach is possible.

## Before submitting

Ask yourself:

- Does this solve the actual problem?
- Is it correct under realistic conditions?
- Is there a simpler, more conventional solution?
- Does every introduced abstraction or dependency justify itself?
- Can another developer understand and maintain it?
- Have I considered failures, edge cases, and regressions?
- Have I verified the change rather than assumed it works?
- Is the codebase better as a result?

## Final principle

Good engineering is not about demonstrating how much complexity you can manage. It is about recognizing how much complexity you can avoid.

Prefer boring, predictable, well-understood solutions. Introduce complexity only when the problem demands it.
