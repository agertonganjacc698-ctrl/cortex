#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>
#import <mach/mach.h>
#import <servers/bootstrap.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static OSErr receiveEvent(const AppleEvent *event, AppleEvent *reply, SRefCon refcon) {
  (void)event; (void)reply; (void)refcon;
  printf("RECEIVED\n"); fflush(stdout); return noErr;
}
int main(int argc, char **argv) {
  if (argc < 2) return 2;
  if (!strcmp(argv[1], "target")) {
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
    OSErr result = AEInstallEventHandler('f03t', 'ping', NewAEEventHandlerUPP(receiveEvent), 0, false);
    if (result != noErr) { printf("INSTALL:%d\n", (int)result); return 2; }
    mach_port_t port = MACH_PORT_NULL;
    kern_return_t registered = mach_port_allocate(mach_task_self(), MACH_PORT_RIGHT_RECEIVE, &port);
    char service[128]; snprintf(service, sizeof(service), "com.cortex.f03.synthetic.%d", getpid());
    if (registered == KERN_SUCCESS) registered = mach_port_insert_right(mach_task_self(), port, port, MACH_MSG_TYPE_MAKE_SEND);
    if (registered == KERN_SUCCESS) registered = bootstrap_register(bootstrap_port, service, port);
    printf("READY %d %s\n", registered, service); fflush(stdout); [NSApp run]; return 0;
  }
  if (argc < 3) return 2;
  if (!strcmp(argv[1], "send")) {
    pid_t pid = (pid_t)strtol(argv[2], NULL, 10);
    AEAddressDesc address = {typeNull, NULL}; AppleEvent event = {typeNull, NULL};
    OSErr result = AECreateDesc(typeKernelProcessID, &pid, sizeof(pid), &address);
    if (result == noErr) result = AECreateAppleEvent('f03t', 'ping', &address, kAutoGenerateReturnID, kAnyTransactionID, &event);
    if (result == noErr) result = AEDeterminePermissionToAutomateTarget(&address, 'f03t', 'ping', false);
    if (result == noErr) result = AESendMessage(&event, NULL, kAENoReply | kAENeverInteract, 60);
    printf("%d\n", (int)result); fflush(stdout);
    AEDisposeDesc(&event); AEDisposeDesc(&address); return 0;
  }
  if (!strcmp(argv[1], "task")) {
    mach_port_t task = MACH_PORT_NULL;
    kern_return_t result = task_for_pid(mach_task_self(), (int)strtol(argv[2], NULL, 10), &task);
    if (task != MACH_PORT_NULL) mach_port_deallocate(mach_task_self(), task);
    printf("%d\n", result); return 0;
  }
  if (!strcmp(argv[1], "lookup")) {
    mach_port_t port = MACH_PORT_NULL;
    kern_return_t result = bootstrap_look_up(bootstrap_port, argv[2], &port);
    if (port != MACH_PORT_NULL) mach_port_deallocate(mach_task_self(), port);
    printf("%d\n", result); return 0;
  }
  return 2;
}
