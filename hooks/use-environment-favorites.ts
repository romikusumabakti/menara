import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useTranslations } from "use-intl";
import {
  favoriteEnvironmentsQuery,
  listEnvironmentsQuery,
  setEnvironmentFavorite,
} from "@/web/api/environments";

type FavoriteList = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof favoriteEnvironmentsQuery>["queryFn"]>
  >
>;

const NONE: FavoriteList = [];

/** The caller's starred environments, oldest star first (empty until loaded). */
export function useFavoriteEnvironments() {
  return useQuery(favoriteEnvironmentsQuery()).data ?? NONE;
}

const MUTATION_KEY = ["environments", "favorites", "set"] as const;

/**
 * Stars or unstars an environment. The list changes at once. Saves run one
 * after another (a shared mutation scope), so the server ends on the latest
 * choice. A failure shows an error toast; once the last pending save settles,
 * the list is refetched, which both confirms a success and rolls back a
 * failure to what the server holds. Only this list is refetched, not every
 * active query.
 */
export function useSetEnvironmentFavorite() {
  const t = useTranslations("environments");
  const queryClient = useQueryClient();
  const key = favoriteEnvironmentsQuery().queryKey;
  return useMutation({
    mutationKey: MUTATION_KEY,
    scope: { id: "environment-favorites" },
    mutationFn: setEnvironmentFavorite,
    onMutate: async ({ environmentId, favorite }) => {
      await queryClient.cancelQueries({ queryKey: key });
      queryClient.setQueryData<FavoriteList>(key, (list = NONE) => {
        if (!favorite) {
          return list.filter((f) => f.environmentId !== environmentId);
        }
        if (list.some((f) => f.environmentId === environmentId)) return list;
        const env = queryClient
          .getQueryData(listEnvironmentsQuery().queryKey)
          ?.find((e) => e.id === environmentId);
        if (!env) return list;
        return [
          ...list,
          {
            environmentId,
            name: env.name,
            slug: env.slug,
            projectKey: env.key,
            // The list only knows the key; the refetch brings the real name.
            projectName: env.key,
            kind: env.kind,
            favoritedAt: new Date().toISOString(),
          },
        ];
      });
    },
    onError: () => {
      toast.error(t("favoriteFailed"));
    },
    onSettled: () => {
      // This mutation still counts as pending inside its own onSettled.
      if (queryClient.isMutating({ mutationKey: MUTATION_KEY }) > 1) return;
      return queryClient.invalidateQueries({ queryKey: key });
    },
  });
}
