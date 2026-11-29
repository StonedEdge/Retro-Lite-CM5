/*
 * wl-no-activation: hides the xdg-activation protocol (xdg_activation_v1) from
 * the program it is loaded into, as if the compositor did not offer it.
 *
 * Why: Qt 6.4's Wayland plugin (Ubuntu 24.04) uses xdg-activation to raise
 * windows. When Azahar hides its second window ("Separate Windows" layout), Qt
 * still records that window as focused and builds the next activation request
 * from it: from a window with no surface and partly freed data. libwayland
 * refuses the null surface and Qt exits ("The Wayland connection experienced a
 * fatal error"); letting the request through instead brought GNOME Shell down.
 * Newer Qt has QT_WAYLAND_DISABLED_INTERFACES=xdg_activation_v1 for this; 6.4
 * does not. Without the protocol Qt sends no activation requests at all, and
 * GNOME gives focus to new windows on its own.
 *
 * How: every wl_registry listener added in the process is wrapped. The wrapper
 * passes every "global" announcement to the program except xdg_activation_v1,
 * so the program never binds it. Everything else is unchanged.
 *
 * Build:  gcc -O2 -shared -fPIC -Wl,-z,lazy -o wl-no-activation.so wl-no-activation.c
 * Use:    LD_PRELOAD=/path/wl-no-activation.so azahar ...
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

struct wl_proxy;
struct wl_registry;

struct wl_registry_listener {
    void (*global)(void *data, struct wl_registry *registry, uint32_t name,
                   const char *interface, uint32_t version);
    void (*global_remove)(void *data, struct wl_registry *registry, uint32_t name);
};

extern const char *wl_proxy_get_class(struct wl_proxy *proxy);

#define HIDDEN "xdg_activation_v1"
#define MAX_REGISTRIES 64

/* The program's own listener for each registry the wrapper stands in for. */
static struct {
    struct wl_registry *registry;
    const struct wl_registry_listener *orig;
} table[MAX_REGISTRIES];
static int used;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;

static const struct wl_registry_listener *orig_for(struct wl_registry *registry)
{
    const struct wl_registry_listener *orig = NULL;
    pthread_mutex_lock(&lock);
    for (int i = 0; i < used; i++)
        if (table[i].registry == registry)
            orig = table[i].orig;
    pthread_mutex_unlock(&lock);
    return orig;
}

static void wrap_global(void *data, struct wl_registry *registry, uint32_t name,
                        const char *interface, uint32_t version)
{
    const struct wl_registry_listener *orig = orig_for(registry);
    if (interface && strcmp(interface, HIDDEN) == 0) {
        fprintf(stderr, "wl-no-activation: hid %s\n", HIDDEN);
        return;
    }
    if (orig && orig->global)
        orig->global(data, registry, name, interface, version);
}

static void wrap_global_remove(void *data, struct wl_registry *registry, uint32_t name)
{
    const struct wl_registry_listener *orig = orig_for(registry);
    if (orig && orig->global_remove)
        orig->global_remove(data, registry, name);
}

static const struct wl_registry_listener wrapper = { wrap_global, wrap_global_remove };

int wl_proxy_add_listener(struct wl_proxy *proxy, void (**implementation)(void), void *data)
{
    static int (*real)(struct wl_proxy *, void (**)(void), void *);
    if (!real)
        real = (int (*)(struct wl_proxy *, void (**)(void), void *))dlsym(RTLD_NEXT, "wl_proxy_add_listener");
    if (!real)
        return -1;

    const char *cls = wl_proxy_get_class(proxy);
    if (cls && strcmp(cls, "wl_registry") == 0) {
        int stored = 0;
        pthread_mutex_lock(&lock);
        /* A registry address can be reused after the old one is destroyed. */
        for (int i = 0; i < used && !stored; i++)
            if (table[i].registry == (struct wl_registry *)proxy) {
                table[i].orig = (const struct wl_registry_listener *)implementation;
                stored = 1;
            }
        if (!stored && used < MAX_REGISTRIES) {
            table[used].registry = (struct wl_registry *)proxy;
            table[used].orig = (const struct wl_registry_listener *)implementation;
            used++;
            stored = 1;
        }
        pthread_mutex_unlock(&lock);
        if (stored)
            return real(proxy, (void (**)(void))&wrapper, data);
    }
    return real(proxy, implementation, data);
}
