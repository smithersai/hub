/* Consumer compiled against the installed C interface. Retain an earlier
 * response across subsequent requests to check its documented lifetime. */
#include "../grove/grove.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(void) {
    char *(*dispatch)(const char *) = grove_dispatch;
    void (*release)(char *) = grove_free;
    release(NULL);
    if (dispatch(NULL) != NULL) return 1;
    char *line = NULL, *previous = NULL, *copy = NULL;
    size_t capacity = 0;
    while (getline(&line, &capacity, stdin) >= 0) {
        char *response = dispatch(line);
        if (!response || (previous && strcmp(previous, copy))) return 2;
        release(previous);
        free(copy);
        previous = response;
        copy = strdup(response);
        if (!copy || puts(response) < 0 || fflush(stdout)) return 3;
    }
    release(previous);
    free(copy);
    free(line);
    return ferror(stdin) ? 4 : 0;
}
