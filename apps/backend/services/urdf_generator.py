# TODO: #4 generate_urdf_xacro() emits only the bare kinematic chain. The
# cora_common launch pipeline needs a top-level xacro with hardware_type /
# gripper_package / initial_positions_file args, a ros2_control include, and a
# Gazebo branch. Compare cora_moveit_config/config/cora.urdf.xacro.
#
# NOTE: this file must keep emitting LITERAL TEXT for the kinematic structure.
# It cannot become a generic xacro that loops robot_layout.yaml, because
# (a) xacro:include with a computed filename inside a macro does not register
# the included macros, and (b) the joint-library macros take *origin as a block
# parameter, which cannot be synthesised from YAML data. Verified on Jazzy —
# see C-O-R-A/configurator#1. The ros2_control blocks CAN be YAML-driven (#5).

# urdf_generator.py
"""
Generates robot.urdf.xacro from the scene graph.
Follows REP-103 (Z-up, metres, radians).
"""

import math
from pathlib import PurePosixPath

from models.schemas import ExportRequest, SceneJoint
from services.self_collision import never_colliding_pairs

# ─── Frame conversion: configurator viewer → URDF ─────────────────────────
# Pure-python 4x4 homogeneous matrices (row-major lists); the backend has no
# numpy dependency.

Mat = list[list[float]]


def _matmul(a: Mat, b: Mat) -> Mat:
    return [[sum(a[i][k] * b[k][j] for k in range(4)) for j in range(4)] for i in range(4)]


def _rx(a: float) -> Mat:
    c, s = math.cos(a), math.sin(a)
    return [[1, 0, 0, 0], [0, c, -s, 0], [0, s, c, 0], [0, 0, 0, 1]]


def _ry(a: float) -> Mat:
    c, s = math.cos(a), math.sin(a)
    return [[c, 0, s, 0], [0, 1, 0, 0], [-s, 0, c, 0], [0, 0, 0, 1]]


def _rz(a: float) -> Mat:
    c, s = math.cos(a), math.sin(a)
    return [[c, -s, 0, 0], [s, c, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]


def _translate(p) -> Mat:
    return [[1, 0, 0, p[0]], [0, 1, 0, p[1]], [0, 0, 1, p[2]], [0, 0, 0, 1]]


def _joint_frame(j: SceneJoint) -> Mat:
    """The viewer's stored frame (connectorMath.ts jointFrameMatrix).

    localRotation is a three.js Euler with order 'XYZ', i.e. R = Rx·Ry·Rz.
    URDF rpy means R = Rz·Ry·Rx, so the triple can NOT be copied verbatim.
    """
    rx, ry, rz = j.localRotation
    return _matmul(_translate(j.localPosition), _matmul(_rx(rx), _matmul(_ry(ry), _rz(rz))))


def _connector_matrix(j: SceneJoint, name: str | None) -> Mat:
    """Connector pose in mesh space (connectorMath.ts connectorMatrix): axes are columns, origin in mm."""
    conns = j.manifest.connectors
    if not conns:
        return _translate((0, 0, 0))
    c = next((c for c in conns if c.name == name), conns[0])
    ax = c.axes
    o = c.origin
    return [
        [ax[0][0], ax[1][0], ax[2][0], o[0] / 1000.0],
        [ax[0][1], ax[1][1], ax[2][1], o[1] / 1000.0],
        [ax[0][2], ax[1][2], ax[2][2], o[2] / 1000.0],
        [0, 0, 0, 1],
    ]


def _to_xyz_rpy(m: Mat) -> tuple[tuple[float, float, float], tuple[float, float, float]]:
    """Decompose into URDF xyz + rpy (R = Rz(yaw)·Ry(pitch)·Rx(roll))."""
    pitch = math.asin(max(-1.0, min(1.0, -m[2][0])))
    if abs(math.cos(pitch)) > 1e-9:
        roll = math.atan2(m[2][1], m[2][2])
        yaw = math.atan2(m[1][0], m[0][0])
    else:  # gimbal lock: fold yaw into roll
        roll = math.atan2(-m[1][2], m[1][1])
        yaw = 0.0

    def clean(v: float) -> float:  # avoid "-0.000000" in the output
        return 0.0 if abs(v) < 5e-7 else v

    xyz = (clean(m[0][3]), clean(m[1][3]), clean(m[2][3]))
    rpy = (clean(roll), clean(pitch), clean(yaw))
    return xyz, rpy


def _urdf_origin(j: SceneJoint, input_connector: str):
    """URDF <origin> of the fixed joint parent_connection → {prefix}_{input}.

    Child joints: the stored frame is already the child-input-connector pose in
    the parent-output-connector frame, so only the Euler order is converted.

    Root joints: the viewer renders the stored frame as the MESH-ORIGIN pose
    inside a scene group rotated Rx(+90°) (glTF Y-up → Z-up world), while the
    URDF origin places the INPUT CONNECTOR relative to base_link. With every
    library macro using visual rpy="π/2 0 0" (link_from_mesh = Rx90) and
    link_from_input = Rx90 · C_in, matching world_from_mesh gives
        origin = Rx90 · jointFrame · C_in
    """
    frame = _joint_frame(j)
    if j.parentInstanceId:
        return _to_xyz_rpy(frame)
    return _to_xyz_rpy(
        _matmul(_rx(math.pi / 2), _matmul(frame, _connector_matrix(j, input_connector)))
    )


# ─── Scene-graph helpers ───────────────────────────────────────────────────

EE_LINK = "endeffector"


def _find_connector(j: SceneJoint, name: str | None):
    """connectorMath.ts findConnector: by name, else the first connector."""
    conns = j.manifest.connectors
    if not conns:
        return None
    return next((c for c in conns if c.name == name), conns[0])


def _input_connector(j: SceneJoint) -> str:
    """Connector of `j` that attaches to its parent (the macro's `input`).

    Mirrors the viewer: an unset input falls back to the manifest's first
    connector. Root joints are placed without one in the viewer, so any
    choice is consistent (_urdf_origin uses the same connector); keep joint_in.
    """
    if not j.parentInstanceId:
        return j.input_connector or "joint_in"
    c = _find_connector(j, j.input_connector)
    return c.name if c else (j.input_connector or "joint_in")


def _parent_connector(parent: SceneJoint, child: SceneJoint) -> str:
    """Connector of `parent` that `child` attaches to.

    Mirrors JointInstance.tsx: by name, else the first 'flange_output'
    connector, else the first connector.
    """
    conns = parent.manifest.connectors
    c = (
        next((c for c in conns if c.name == child.parent_connector), None)
        or next((c for c in conns if c.type == "flange_output"), None)
        or (conns[0] if conns else None)
    )
    return c.name if c else (child.parent_connector or "joint_out")


def _free_connector(j: SceneJoint) -> str:
    """The flange a module does NOT use to attach to its parent."""
    return "joint_in" if _input_connector(j) == "joint_out" else "joint_out"


def _body_link(j: SceneJoint) -> str:
    """Name of the link carrying the module's geometry, as the library macros define it."""
    if j.manifest.jid == "base_joint":
        return f"{j.jointName}_base_link"
    return f"{j.jointName}_{j.manifest.jid}_link"


def _parents(req: ExportRequest) -> dict[str, SceneJoint | None]:
    """instanceId → parent joint (None for roots or dangling parent ids)."""
    by_id = {j.instanceId: j for j in req.joints}
    return {j.instanceId: by_id.get(j.parentInstanceId) for j in req.joints}


def _tip_joint(req: ExportRequest) -> SceneJoint | None:
    """The module the end effector sits on: the deepest leaf of the tree.

    Children are derived from parentInstanceId rather than childInstanceIds,
    which the frontend does not always keep in sync.
    """
    if not req.joints:
        return None
    parents = _parents(req)
    has_child = {p.instanceId for p in parents.values() if p is not None}

    def depth(j: SceneJoint) -> int:
        d = 0
        while (p := parents[j.instanceId]) is not None and d <= len(req.joints):
            j, d = p, d + 1
        return d

    leaves = [j for j in req.joints if j.instanceId not in has_child]
    # max() keeps the first of equal depth, i.e. the earliest in scene order
    return max(leaves or req.joints, key=depth)


BASE_PREFIX = "base"


def _canonical(req: ExportRequest) -> ExportRequest:
    """Request with the robot's base module renamed to BASE_PREFIX.

    cora_common addresses the base by its link names (base_base_link,
    base_joint_in, base_joint_out — SRDF collision pairs etc.), so the base must
    not inherit whatever name it was given in the configurator. Only applied
    when the design has exactly one root base_joint and nothing else is
    already called BASE_PREFIX.
    """
    roots = [j for j in req.joints if j.manifest.jid == "base_joint" and not j.parentInstanceId]
    if len(roots) != 1 or roots[0].jointName == BASE_PREFIX:
        return req
    if any(j.jointName == BASE_PREFIX for j in req.joints):
        return req
    base_id = roots[0].instanceId
    return req.model_copy(update={"joints": [
        j.model_copy(update={"jointName": BASE_PREFIX}) if j.instanceId == base_id else j
        for j in req.joints
    ]})


def _xacro_filename(j: SceneJoint) -> str:
    """The macro file the manifest points at, as installed by <jid>_description."""
    if j.manifest.urdf:
        return PurePosixPath(j.manifest.urdf).name
    return f"{j.manifest.jid}.urdf.xacro"


def _tip_link(req: ExportRequest) -> str:
    return EE_LINK if req.joints else "base_link"


# ─── URDF ──────────────────────────────────────────────────────────────────

def generate_urdf_xacro(req: ExportRequest) -> str:
    req = _canonical(req)
    parents = _parents(req)

    lines = [
        '<?xml version="1.0"?>',
        f'<robot name="{req.robot_name}" xmlns:xacro="http://www.ros.org/wiki/xacro">',
        "",
        '  <xacro:property name="robot_name" value="' + req.robot_name + '" />',
        "",
        '  <link name="base_link">',
        "    <inertial>",
        '      <mass value="0" />',
        '      <inertia ixx="0" ixy="0" ixz="0" iyy="0" iyz="0" izz="0" />',
        "    </inertial>",
        "  </link>",
        "",
        "  <!-- ─── Joints ─────────────────────────────────────────── -->",
    ]

    # Include each unique joint type once
    seen_types: set[str] = set()
    for joint in req.joints:
        if joint.manifest.jid not in seen_types:
            seen_types.add(joint.manifest.jid)
            lines.append(
                f'  <xacro:include filename="$(find {joint.manifest.jid}_description)'
                f'/urdf/{_xacro_filename(joint)}"/>'
            )
    lines.append("")

    for joint in req.joints:
        parent = parents[joint.instanceId]
        if parent is not None:
            parent_connection = f"{parent.jointName}_{_parent_connector(parent, joint)}"
        else:
            parent_connection = "base_link"

        lines += _joint_xml(joint, joint.jointName, parent_connection)

    # End-effector frame on the free flange of the tip module. Downstream
    # (cora_common SRDF, servo, CoDi, gripper xacros) refer to it by name.
    tip = _tip_joint(req)
    if tip is not None:
        lines += [
            "  <!-- ─── End effector ──────────────────────────────────── -->",
            f'  <link name="{EE_LINK}"/>',
            f'  <joint name="{tip.jointName}_to_{EE_LINK}" type="fixed">',
            f'    <parent link="{tip.jointName}_{_free_connector(tip)}"/>',
            f'    <child link="{EE_LINK}"/>',
            "  </joint>",
            "",
        ]

    lines += ["</robot>"]
    return "\n".join(lines)


def _joint_xml(j: SceneJoint, prefix: str, parent_connection: str) -> list[str]:
    m = j.manifest
    child_input = _input_connector(j)

    # Converted from the viewer's frame conventions (Euler order, and the
    # root joint's mesh-origin placement) — see _urdf_origin.
    pos, rot = _urdf_origin(j, child_input)

    attributes = [
        f'    prefix="{prefix}"',
        f'    parent_connection="{parent_connection}"',
        f'    input="{child_input}"',
    ]
    if m.joint_type != "fixed":
        attributes.extend(
            [
                f'    lower="{m.parameters.limits.min}"',
                f'    upper="{m.parameters.limits.max}"',
            ]
        )
        # Same derivation as moveit_generator._joint_limits so the URDF and
        # joint_limits.yaml agree: max_speed is deg/s, max_torque is Nm.
        # Unset specs keep the macro defaults.
        if m.specs.max_torque:
            attributes.append(f'    effort="{m.specs.max_torque:g}"')
        if m.specs.max_speed:
            attributes.append(f'    velocity="{m.specs.max_speed * math.pi / 180:.4f}"')
    attributes[-1] += ">"

    return [
        f"  <xacro:{m.jid}",
        *attributes,
        f'    <origin xyz="{pos[0]:.6f} {pos[1]:.6f} {pos[2]:.6f}"',
        f'            rpy="{rot[0]:.6f} {rot[1]:.6f} {rot[2]:.6f}"/>',
        f"  </xacro:{m.jid}>",
        "",
    ]


# ─── SRDF ──────────────────────────────────────────────────────────────────

# TODO: #6 also missing: an arm_with_gripper group and an <end_effector> element.
def generate_srdf(req: ExportRequest) -> str:
    req = _canonical(req)
    movable = [j for j in req.joints if j.manifest.joint_type not in ("fixed",)]

    def home_value(j: SceneJoint) -> float:
        lim = j.manifest.parameters.limits
        return min(max(0.0, lim.min), lim.max)

    joint_lines = "\n".join(
        f'    <joint name="{j.jointName}" value="{home_value(j):g}"/>' for j in movable
    )
    group_state = (
        f"""  <!-- Default robot configuration (all zeros, clamped to the limits) -->
  <group_state name="home" group="arm">
{joint_lines}
  </group_state>
"""
        if movable
        else ""
    )

    # Adjacent modules touch at their mating flanges, so MoveIt must not treat
    # that permanent contact as a collision.
    parents = _parents(req)
    pairs = []
    for j in req.joints:
        p = parents[j.instanceId]
        if p is not None:
            pairs.append((_body_link(p), _body_link(j)))
    never = never_colliding_pairs(
        req,
        body_link=_body_link,
        input_connector=_input_connector,
        parent_connector=_parent_connector,
        joint_frame=_joint_frame,
        exclude={frozenset(p) for p in pairs},
    )
    collision_lines = "\n".join(
        [f'  <disable_collisions link1="{a}" link2="{b}" reason="Adjacent"/>' for a, b in pairs]
        + [f'  <disable_collisions link1="{a}" link2="{b}" reason="Never"/>' for a, b in never]
    )

    return f"""<?xml version="1.0"?>
<robot name="{req.robot_name}">

  <!-- Planning group for the full arm -->
  <group name="arm">
    <chain base_link="base_link" tip_link="{_tip_link(req)}"/>
  </group>

{group_state}
  <!-- Virtual joint to world -->
  <virtual_joint name="virtual_joint" type="fixed"
    parent_frame="world" child_link="base_link"/>

  <!-- Self-collision: adjacent modules, and pairs that never touched in a
       sampled sweep of the joint space (see services/self_collision.py) -->
{collision_lines}

</robot>
"""
