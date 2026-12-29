#ifndef GROVE_H
#define GROVE_H
#ifdef __cplusplus
extern "C" {
#endif
/* Blocking call. Pass one UTF-8 action object including an absolute repo path.
 * Returns an owned JSON response, or NULL on allocation failure or NULL input.
 * Always release a non-null response once with grove_free. */
char *grove_dispatch(const char *request);
void grove_free(char *response);
#ifdef __cplusplus
}
#endif
#endif
