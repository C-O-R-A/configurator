"""
Self-collision sweep for the SRDF's "Never" disable_collisions pairs.

Same idea as the MoveIt Setup Assistant's collision matrix: sample random
joint configurations and disable checking for module pairs that never touch.

Geometry is approximated CONSERVATIVELY: every primitive of a module's visual
GLB is wrapped in its bounding sphere, so the spheres always contain the real
part. A pair is only reported as "Never" if its spheres stay apart in every
sample, so an over-estimate can only cost a few disabled pairs, never hide a
real collision. Modules whose mesh cannot be read are never reported.

Kinematics are evaluated in each module's mesh space straight from the
manifest connectors — the same composition the viewer renders and the
generated URDF reproduces (verified against xacro output):

    child_mesh = parent_mesh · conn(parent, parent_connector) · jointFrame · conn(child, input)⁻¹

with a revolute module's joint_out connector turning by Rz(q) about its own z.
"""

from __future__ import annotations

import json
import math
import random
import struct
from functools import lru_cache
from pathlib import Path

from config import JOINT_LIBRARY
from models.schemas import ExportRequest, JointManifest, SceneJoint

SAMPLES = 2000
SEED = 0  # deterministic output: the same scene always yields the same SRDF

Mat = list[list[float]]
Sphere = tuple[tuple[float, float, float], float]  # centre (mesh space, m), radius


# ─── Math ──────────────────────────────────────────────────────────────────

def _matmul(a: Mat, b: Mat) -> Mat:
    return [[sum(a[i][k] * b[k][j] for k in range(4)) for j in range(4)] for i in range(4)]


def _rigid_inv(m: Mat) -> Mat:
    r = [[m[j][i] for j in range(3)] for i in range(3)]  # Rᵀ
    t = [-sum(r[i][k] * m[k][3] for k in range(3)) for i in range(3)]
    return [r[0] + [t[0]], r[1] + [t[1]], r[2] + [t[2]], [0, 0, 0, 1]]


def _rz(a: float) -> Mat:
    c, s = math.cos(a), math.sin(a)
    return [[c, -s, 0, 0], [s, c, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]


def _apply(m: Mat, p) -> tuple[float, float, float]:
    return tuple(m[i][0] * p[0] + m[i][1] * p[1] + m[i][2] * p[2] + m[i][3] for i in range(3))


def _trs(node: dict) -> Mat:
    """glTF node local transform (column-major `matrix`, or T·R·S)."""
    if "matrix" in node:
        v = node["matrix"]
        return [[v[c * 4 + r] for c in range(4)] for r in range(4)]
    tx, ty, tz = node.get("translation", (0, 0, 0))
    x, y, z, w = node.get("rotation", (0, 0, 0, 1))
    sx, sy, sz = node.get("scale", (1, 1, 1))
    r = [
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ]
    return [
        [r[0][0] * sx, r[0][1] * sy, r[0][2] * sz, tx],
        [r[1][0] * sx, r[1][1] * sy, r[1][2] * sz, ty],
        [r[2][0] * sx, r[2][1] * sy, r[2][2] * sz, tz],
        [0, 0, 0, 1],
    ]


# ─── Geometry ──────────────────────────────────────────────────────────────

@lru_cache(maxsize=None)
def _mesh_spheres(jid: str, visual: str) -> tuple[Sphere, ...] | None:
    """One bounding sphere per mesh primitive, in the module's mesh space."""
    path = Path(JOINT_LIBRARY) / "joints" / jid / visual
    try:
        data = path.read_bytes()
        if data[:4] != b"glTF":
            return None
        gltf = json.loads(data[20:20 + struct.unpack("<I", data[12:16])[0]])
    except (OSError, ValueError, struct.error):
        return None

    accessors = gltf.get("accessors", [])
    nodes = gltf.get("nodes", [])
    spheres: list[Sphere] = []

    def visit(idx: int, parent: Mat) -> None:
        node = nodes[idx]
        world = _matmul(parent, _trs(node))
        if "mesh" in node:
            for prim in gltf["meshes"][node["mesh"]].get("primitives", []):
                acc = accessors[prim["attributes"]["POSITION"]]
                lo, hi = acc["min"], acc["max"]  # required for POSITION by the spec
                corners = [
                    _apply(world, (x, y, z))
                    for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])
                ]
                c = tuple(sum(p[i] for p in corners) / 8 for i in range(3))
                r = max(math.dist(c, p) for p in corners)
                spheres.append((c, r))
        for child in node.get("children", []):
            visit(child, world)

    identity = [[1.0 if i == j else 0.0 for j in range(4)] for i in range(4)]
    scene = gltf.get("scenes", [{}])[gltf.get("scene", 0)]
    try:
        for root in scene.get("nodes", range(len(nodes))):
            visit(root, identity)
    except (KeyError, IndexError):
        return None
    return tuple(spheres) or None


# ─── Kinematics ────────────────────────────────────────────────────────────

def _connector(m: JointManifest, name: str) -> Mat:
    c = next((c for c in m.connectors if c.name == name), m.connectors[0])
    ax, o = c.axes, c.origin
    return [
        [ax[0][0], ax[1][0], ax[2][0], o[0] / 1000.0],
        [ax[0][1], ax[1][1], ax[2][1], o[1] / 1000.0],
        [ax[0][2], ax[1][2], ax[2][2], o[2] / 1000.0],
        [0, 0, 0, 1],
    ]


def _is_movable(j: SceneJoint) -> bool:
    return j.manifest.joint_type not in ("fixed",)


def _conn(j: SceneJoint, name: str, q: float) -> Mat:
    m = _connector(j.manifest, name)
    # the revolute output flange turns about its own z (library macro convention)
    return _matmul(m, _rz(q)) if name == "joint_out" and _is_movable(j) else m


def mesh_poses(order, by_id, q, input_connector, parent_connector, joint_frame) -> dict[str, Mat]:
    """Mesh-space pose of every module for joint values q (instanceId -> rad).

    `order` must list parents before children. Root modules sit at their
    stored frame (the common world offset does not affect collisions).
    """
    mesh: dict[str, Mat] = {}
    for j in order:
        p = by_id.get(j.parentInstanceId)
        frame = joint_frame(j)
        if p is None:
            mesh[j.instanceId] = frame
            continue
        attach = _matmul(mesh[p.instanceId], _conn(p, parent_connector(p, j), q.get(p.instanceId, 0.0)))
        mesh[j.instanceId] = _matmul(
            _matmul(attach, frame),
            _rigid_inv(_conn(j, input_connector(j), q.get(j.instanceId, 0.0))),
        )
    return mesh


def never_colliding_pairs(
    req: ExportRequest,
    body_link,          # SceneJoint -> link name
    input_connector,    # SceneJoint -> connector name
    parent_connector,   # (parent, child) -> connector name
    joint_frame,        # SceneJoint -> Mat (viewer's stored frame)
    exclude: set[frozenset[str]],
) -> list[tuple[str, str]]:
    joints = [j for j in req.joints if j.manifest.connectors]
    by_id = {j.instanceId: j for j in joints}

    # parents before children
    order: list[SceneJoint] = []
    placed: set[str] = set()
    pending = list(joints)
    while pending:
        progressed = False
        for j in list(pending):
            p = by_id.get(j.parentInstanceId)
            if p is None or p.instanceId in placed:
                order.append(j)
                placed.add(j.instanceId)
                pending.remove(j)
                progressed = True
        if not progressed:  # cycle / dangling reference: give up safely
            return []

    spheres = {
        j.instanceId: _mesh_spheres(j.manifest.jid, j.manifest.mesh.visual) if j.manifest.mesh else None
        for j in order
    }
    with_geometry = [j for j in order if spheres[j.instanceId]]
    candidates = {
        (a.instanceId, b.instanceId)
        for i, a in enumerate(with_geometry)
        for b in with_geometry[i + 1:]
        if frozenset((body_link(a), body_link(b))) not in exclude
    }
    if not candidates:
        return []

    rng = random.Random(SEED)
    collided: set[tuple[str, str]] = set()
    for sample in range(SAMPLES + 1):
        q = {
            j.instanceId: 0.0 if sample == 0 or not _is_movable(j)
            else rng.uniform(j.manifest.parameters.limits.min, j.manifest.parameters.limits.max)
            for j in order
        }
        mesh = mesh_poses(order, by_id, q, input_connector, parent_connector, joint_frame)

        world = {
            jid: [(_apply(mesh[jid], c), r) for c, r in spheres[jid]]
            for jid in mesh if spheres[jid]
        }
        for pair in candidates - collided:
            a, b = pair
            if any(
                math.dist(ca, cb) < ra + rb
                for ca, ra in world[a] for cb, rb in world[b]
            ):
                collided.add(pair)
        if collided == candidates:
            return []

    return sorted(
        (body_link(by_id[a]), body_link(by_id[b])) for a, b in candidates - collided
    )
