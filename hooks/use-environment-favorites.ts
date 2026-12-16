import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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

/**
 * Stars or unstars an environment. The favorites list changes at once and
 * rolls back if the request fails; the mutation's own refetch then settles it
 * to the server's order.
 */
export function useSetEnvironmentFavorite() {
  const queryClient = useQueryClient();
  const key = favoriteEnvironmentsQuery().queryKey;
  return useMutation({
    mutationFn: setEnvironmentFavorite,
    onMutate: async ({ environmentId, favorite }) => {
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<FavoriteList>(key);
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
      return { previous };
    },
    onError: (_error, _input, context) => {
      queryClient.setQueryData(key, context?.previous);
    },
  });
}
