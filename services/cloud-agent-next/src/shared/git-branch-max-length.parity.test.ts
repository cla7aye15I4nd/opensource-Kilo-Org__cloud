import { describe, expect, it, vi } from 'vitest';
import * as canonical from '@kilocode/session-ingest-contracts';
import type * as SessionIngestContracts from '@kilocode/session-ingest-contracts';
import {
  MAX_GIT_BRANCH_LENGTH as mirroredMaxLength,
  branchNameSchema as mirroredBranchNameSchema,
  isValidGitBranchName as mirroredIsValidGitBranchName,
  optionalReviewBaseBranchSchema as mirroredOptionalReviewBaseBranchSchema,
} from './git-branch.js';

const branchNameSamples = [
  'main',
  'release/2.x',
  'feature/valid-name',
  '',
  'HEAD',
  'refs/heads/main',
  '--upload-pack=other',
  'bad..ref',
  'bad:ref',
  "bad'ref",
  'feature.lock',
  ' feature',
  'feature ',
  'x'.repeat(256),
  'a@b',
];

describe('git branch validation parity', () => {
  it('keeps the wrapper-safe mirror equal to the canonical constant', () => {
    expect(mirroredMaxLength).toBe(canonical.MAX_GIT_BRANCH_LENGTH);
  });

  it('keeps the wrapper-safe branch name validator in parity with the canonical export', () => {
    for (const sample of branchNameSamples) {
      for (const options of [
        {},
        { rejectHead: true },
        { rejectRefsPrefix: true },
        { rejectLeadingPlus: true },
        { rejectApostrophe: true },
        { maxLength: 12 },
      ]) {
        expect(mirroredIsValidGitBranchName(sample, options)).toBe(
          canonical.isValidGitBranchName(sample, options)
        );
      }
    }
  });

  it('keeps the wrapper-safe branch schemas in parity with the canonical exports', () => {
    for (const sample of branchNameSamples) {
      expect(mirroredBranchNameSchema.safeParse(sample).success).toBe(
        canonical.branchNameSchema.safeParse(sample).success
      );
      expect(mirroredOptionalReviewBaseBranchSchema.parse(sample)).toBe(
        canonical.optionalReviewBaseBranchSchema.parse(sample)
      );
    }
  });

  it('enforces the shared constant in the consolidated v1 repository schema', async () => {
    // Keep the sentinel distinct from the canonical bound.
    const sentinel = 8;
    expect(sentinel).not.toBe(canonical.MAX_GIT_BRANCH_LENGTH);
    vi.resetModules();
    vi.doMock('@kilocode/session-ingest-contracts', async importOriginal => {
      const actual = await importOriginal<typeof SessionIngestContracts>();
      return { ...actual, MAX_GIT_BRANCH_LENGTH: sentinel };
    });
    try {
      const { repositorySchema } = await import('../v1/schemas.js');
      const base = { platform: 'github', fullName: 'owner/name' } as const;
      expect(repositorySchema.safeParse({ ...base, branch: 'a'.repeat(sentinel) }).success).toBe(
        true
      );
      expect(
        repositorySchema.safeParse({ ...base, branch: 'a'.repeat(sentinel + 1) }).success
      ).toBe(false);
    } finally {
      vi.doUnmock('@kilocode/session-ingest-contracts');
      vi.resetModules();
    }
  });
});
