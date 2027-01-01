#define _DARWIN_C_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/attr.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <unistd.h>

// Experiment protocol: NUL-terminated absolute paths in, one JSON line per path out.
// The observations describe metadata at query time. Callers still read file contents.
//
// getattrlist places extended common attributes in forkattr, in this order.
// The kernel aligns fields to four bytes and reports which fields are supported.
struct __attribute__((packed, aligned(4))) clone_attributes {
    uint32_t size;
    attribute_set_t returned;
    uint64_t clone_id;
    uint64_t flags;
    uint32_t ref_count;
};

struct observation {
    bool regular;
    bool apfs;
    struct stat identity;
    struct clone_attributes attributes;
    int error;
};

static int read_clone_attributes(int fd, struct clone_attributes *attributes) {
    struct attrlist request = {
        .bitmapcount = ATTR_BIT_MAP_COUNT,
        .commonattr = ATTR_CMN_RETURNED_ATTRS,
        .forkattr = ATTR_CMNEXT_CLONEID | ATTR_CMNEXT_EXT_FLAGS | ATTR_CMNEXT_CLONE_REFCNT,
    };
    const unsigned long options =
        FSOPT_ATTR_CMN_EXTENDED | FSOPT_PACK_INVAL_ATTRS | FSOPT_REPORT_FULLSIZE;
    if (fgetattrlist(fd, &request, attributes, sizeof(*attributes), options) != 0) {
        return errno;
    }
    if (attributes->size != sizeof(*attributes)) {
        return EIO;
    }
    return 0;
}

static void observe_fd(int fd, struct observation *result) {
    if (fstat(fd, &result->identity) != 0) {
        result->error = errno;
        return;
    }
    if (!S_ISREG(result->identity.st_mode)) {
        result->error = EINVAL;
        return;
    }
    result->regular = true;

    struct statfs volume;
    if (fstatfs(fd, &volume) != 0) {
        result->error = errno;
        return;
    }
    result->apfs = strcmp(volume.f_fstypename, "apfs") == 0;
    if (result->apfs) {
        result->error = read_clone_attributes(fd, &result->attributes);
    }
}

static struct observation observe_path(const char *path) {
    struct observation result = {0};
    if (path[0] != '/') {
        result.error = EINVAL;
        return result;
    }
    // The file descriptor ties the metadata to one object and rejects symlink leaves.
    const int fd = open(path, O_EVTONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    if (fd < 0) {
        result.error = errno;
        return result;
    }
    observe_fd(fd, &result);
    if (close(fd) != 0 && result.error == 0) {
        result.error = errno;
    }
    return result;
}

static const char *json_bool(bool value) {
    return value ? "true" : "false";
}

// apfs means the filesystem of a regular file was confirmed as APFS.
// Clone fields are independently nullable when Darwin omits their support bits.
// Clone IDs are volume-local observations. Flags describe this file, with no peer identity.
static void write_observation(const struct observation *result) {
    const struct clone_attributes *attrs = &result->attributes;
    const attrgroup_t returned = result->error == 0 ? attrs->returned.forkattr : 0;
    printf("{\"apfs\":%s,\"cloneId\":", json_bool(result->apfs));
    if ((returned & ATTR_CMNEXT_CLONEID) != 0 && attrs->clone_id != 0) {
        printf("\"%" PRIu64 "\"", attrs->clone_id);
    } else {
        fputs("null", stdout);
    }
    fputs(",\"refCount\":", stdout);
    if ((returned & ATTR_CMNEXT_CLONE_REFCNT) != 0) {
        printf("%" PRIu32, attrs->ref_count);
    } else {
        fputs("null", stdout);
    }
    if (result->regular) {
        printf(",\"dev\":\"%" PRIuMAX "\",\"ino\":\"%" PRIuMAX "\"",
               (uintmax_t)(uint32_t)result->identity.st_dev, (uintmax_t)result->identity.st_ino);
    } else {
        fputs(",\"dev\":null,\"ino\":null", stdout);
    }
    if ((returned & ATTR_CMNEXT_EXT_FLAGS) != 0) {
        printf(",\"mayShareBlocks\":%s,\"sharesAllBlocks\":%s",
               json_bool((attrs->flags & EF_MAY_SHARE_BLOCKS) != 0),
               json_bool((attrs->flags & EF_SHARES_ALL_BLOCKS) != 0));
    } else {
        fputs(",\"mayShareBlocks\":null,\"sharesAllBlocks\":null", stdout);
    }
    if (result->error != 0) {
        printf(",\"errno\":%d}\n", result->error);
    } else {
        puts(",\"errno\":null}");
    }
}

int main(void) {
    const char *isolated = getenv("JAVA_LSP_ISOLATED_VALIDATION");
    if (isolated == NULL || strcmp(isolated, "1") != 0) {
        fputs("JAVA_LSP_ISOLATED_VALIDATION=1 is required\n", stderr);
        return 1;
    }
    char *path = NULL;
    size_t capacity = 0;
    ssize_t length;
    while ((length = getdelim(&path, &capacity, '\0', stdin)) > 0) {
        if (path[length - 1] != '\0') {
            fputs("Expected a NUL-terminated path\n", stderr);
            free(path);
            return 1;
        }
        const struct observation result = observe_path(path);
        write_observation(&result);
    }
    free(path);
    if (!feof(stdin) || ferror(stdin) || fflush(stdout) == EOF || ferror(stdout)) {
        fputs("Failed to read paths or write observations\n", stderr);
        return 1;
    }
    return 0;
}
