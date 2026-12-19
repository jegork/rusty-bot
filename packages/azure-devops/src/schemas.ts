import { z } from "zod";

export const AdoPullRequestSchema = z.object({
  pullRequestId: z.number(),
  title: z.string(),
  description: z.string().nullable().optional(),
  createdBy: z
    .object({
      id: z.string().optional(),
      displayName: z.string().optional(),
      uniqueName: z.string().optional(),
    })
    .nullable()
    .optional(),
  sourceRefName: z.string(),
  targetRefName: z.string(),
  lastMergeSourceCommit: z
    .object({
      commitId: z.string(),
    })
    .nullable()
    .optional(),
  repository: z
    .object({
      webUrl: z.string().optional(),
    })
    .optional(),
});

const AdoCommitRefSchema = z
  .object({
    commitId: z.string(),
  })
  .nullable()
  .optional();

export const AdoIterationSchema = z.object({
  id: z.number(),
  sourceRefCommit: AdoCommitRefSchema,
  /** the merge base of source and target when the iteration was pushed */
  commonRefCommit: AdoCommitRefSchema,
});

export const AdoIterationsSchema = z.object({
  value: z.array(AdoIterationSchema),
});

export const AdoChangeEntrySchema = z.object({
  changeType: z.string(),
  item: z
    .object({
      path: z.string().nullable(),
      gitObjectType: z.string().optional(),
    })
    .nullable(),
  originalPath: z.string().nullable().optional(),
});

export const AdoChangesSchema = z.object({
  changeEntries: z.array(AdoChangeEntrySchema),
  // a positive continuation means the listing stopped before the last change
  nextSkip: z.number().optional(),
  nextTop: z.number().optional(),
});

export const AdoThreadSchema = z.object({
  id: z.number(),
  comments: z.array(
    z.object({
      id: z.number(),
      content: z.string().optional(),
    }),
  ),
  status: z.union([z.number(), z.string()]).optional(),
});

export const AdoThreadsSchema = z.object({
  value: z.array(AdoThreadSchema),
});

export const AdoSearchResultSchema = z.object({
  results: z
    .array(
      z.object({
        fileName: z.string().optional(),
        path: z.string().optional(),
      }),
    )
    .optional(),
});

export const AdoLabelsSchema = z.object({
  value: z.array(z.object({ name: z.string() })),
});

export const AdoPrWorkItemsSchema = z.object({
  value: z.array(
    z.object({
      id: z.string(),
      url: z.string().optional(),
    }),
  ),
});

export const AdoItemsSchema = z.object({
  value: z.array(
    z.object({
      path: z.string(),
      gitObjectType: z.string().optional(),
      isFolder: z.boolean().optional(),
    }),
  ),
});

export const AdoReviewersSchema = z.object({
  value: z.array(
    z.object({
      id: z.string(),
      vote: z.number().default(0),
      isRequired: z.boolean().optional(),
    }),
  ),
});

export const AdoIdentitiesSchema = z.object({
  value: z.array(
    z.object({
      id: z.string(),
      isActive: z.boolean().optional(),
    }),
  ),
});
