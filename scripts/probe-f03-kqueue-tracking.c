/* Synthetic-only: test whether Darwin kqueue NOTE_TRACK follows a fork. */
#include <sys/event.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

int main(int argc, char **argv) {
  int track = argc < 2 || strcmp(argv[1], "fork-only") != 0;
  int go[2], ids[2];
  if (pipe(go) || pipe(ids)) return 2;
  pid_t child = fork();
  if (child < 0) return 3;
  if (child == 0) {
    close(go[1]); close(ids[0]); char byte;
    if (read(go[0], &byte, 1) != 1) _exit(10);
    pid_t grandchild = fork();
    if (grandchild < 0) _exit(11);
    if (grandchild == 0) { setsid(); usleep(350000); _exit(0); }
    if (write(ids[1], &grandchild, sizeof(grandchild)) != sizeof(grandchild)) _exit(12);
    int status; if (waitpid(grandchild, &status, 0) != grandchild) _exit(13);
    _exit(0);
  }
  close(go[0]); close(ids[1]);
  int q = kqueue(); if (q < 0) return 4;
  struct kevent change, events[8];
  EV_SET(&change, (uintptr_t)child, EVFILT_PROC, EV_ADD | EV_ENABLE, NOTE_FORK | NOTE_EXIT | (track ? NOTE_TRACK : 0), 0, NULL);
  if (kevent(q, &change, 1, NULL, 0, NULL) < 0) {
    printf("register_error=%d %s\n", errno, strerror(errno)); close(go[1]); waitpid(child, NULL, 0); return 5;
  }
  if (write(go[1], "x", 1) != 1) return 6;
  close(go[1]); pid_t grandchild;
  if (read(ids[0], &grandchild, sizeof(grandchild)) != sizeof(grandchild)) return 7;
  close(ids[0]);
  struct timespec ts = { .tv_sec = 1, .tv_nsec = 0 };
  int child_fork = 0, descendant_event = 0, fork_data = 0;
  for (int i = 0; i < 4; i++) {
    int n = kevent(q, NULL, 0, events, 8, &ts);
    if (n < 0) { perror("kevent"); break; }
    if (!n) break;
    for (int j = 0; j < n; j++) {
      printf("event ident=%lu flags=0x%x fflags=0x%x data=%ld\n", (unsigned long)events[j].ident, events[j].flags, events[j].fflags, (long)events[j].data);
      if (events[j].ident == (uintptr_t)child && (events[j].fflags & NOTE_FORK)) { child_fork = 1; fork_data = (int)events[j].data; }
      if (events[j].ident == (uintptr_t)grandchild) descendant_event = 1;
    }
  }
  int status = 0; waitpid(child, &status, 0); close(q);
  printf("child=%d grandchild=%d fork_observed=%d fork_data=%d descendant_event=%d child_status=%d\n", child, grandchild, child_fork, fork_data, descendant_event, WIFEXITED(status) ? WEXITSTATUS(status) : -1);
  return WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : 8;
}
